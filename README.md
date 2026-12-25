# Nexus

**简体中文** · [English](README.en.md)

[![Version](https://img.shields.io/badge/version-1.7.36-5b5bd6)](https://github.com/lisheng76/nexus/releases)
[![Tests](https://img.shields.io/badge/tests-11%2F11%20passing-1f9d6b)](tests)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.5-339933)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-9.12.3-f69220)](https://pnpm.io)
[![Port](https://img.shields.io/badge/default%20port-8091-blue)](apps/gateway/src/main.ts)

Nexus 是一个基于 **Cordis 插件架构** 的多智能体、多用户协作工作台与聊天平台：内置单聊/群聊、CLI/远程智能体、LLM 供应商与模型选择、TTS 朗读、工作区文件与版本快照、好友与外部渠道、第三方插件安装，并提供完整的桌面与移动端自适应 Web UI。

---

## 目录

- [功能亮点](#功能亮点)
- [系统架构](#系统架构)
- [仓库结构](#仓库结构)
- [快速开始](#快速开始)
- [环境变量](#环境变量)
- [数据目录](#数据目录)
- [智能体适配器](#智能体适配器)
- [消息渲染与交互](#消息渲染与交互)
- [自适应 Web UI](#自适应-web-ui)
- [API 概览](#api-概览)
- [插件系统](#插件系统)
- [开发与测试](#开发与测试)
- [安全说明](#安全说明)
- [版本记录](#版本记录)
- [当前限制](#当前限制)

---

## 功能亮点

### 账号、权限与安全
- 本地账号（Argon2id 密码哈希）+ HttpOnly Cookie 会话 + 个人 API Token（`nx_…`，仅创建时显示一次）
- `superadmin` / `user` 两类角色；每用户独立 Agent 授权
- 用户级 / 系统级资源隔离（Agent、LLM 供应商、插件配置等）
- 管理员可开关用户注册、配置注册是否需要审核
- 审计日志记录登录、用户、Agent、插件、供应商、回滚等管理操作
- API Key 等敏感信息使用 **AES-256-GCM** 加密落库，接口只返回掩码状态

### 单聊
- 会话创建/重命名/删除、SSE 流式输出（思考、文本、工具调用）、停止生成
- 附件上传（图片、音频、视频、HTML、PDF、CSV、JSON、文本等）
- **`#` 工作区文件上下文**：从当前工作区选择文件，服务端校验并内联文本内容到 Prompt
- **`/` 斜杠菜单**：列出可用智能体与命令（`/new`、`/stop`、`/clear`、`/help`），可即时切换当前会话智能体
- **运行时长**：Agent 适配器默认**不设置运行超时**，长任务可长时间运行（可在 Agent `config.timeoutSeconds` 中显式配置超时秒数，未配置/0 表示不超时）；运行中的会话在标题旁显示蓝色闪烁圆点
- **移动端细节**：底部导航按钮更紧凑；群成员标签（含智能体）的移除 `×` 始终可见可点；会话条单行横向滑动
- **当前会话切换智能体**：单聊顶部下拉菜单（或 `/agent`）切换智能体后，原会话消息保留，下一条消息会把此前用户/助手对话作为上下文带入新智能体继续聊天
- 运行中发送消息：无状态适配器自动 **steer**（中止当前运行并以新消息重启），有状态 CLI 适配器自动**排队**在当前回复结束后执行
- 自动附件上下文：Agent 生成/修改的工作区文件自动挂到回复并内联渲染

### 群聊
- 成员支持智能体、好友用户、外部渠道联系人
- **顺序发言 / 并行回答**：顶部群名称右侧下拉框，任何群成员均可切换，修改后立即生效
- 共享上下文（可开关），SSE 流式输出
- **`@` 成员选择**：弹出本群成员列表并插入
- **`#` 工作区文件选择**：选择群主工作区文件作为上下文
- **生成文件同步**：群聊一轮执行后比较工作区差异，将本轮新增/修改的文件推送到所有用户成员工作区，并为每个工作区创建版本快照
- 群附件（存放在群主工作区，任何成员可预览）、群消息按成员/批次回滚与原分支恢复

### 智能体与模型
- 内置适配器：`echo`、`prime-agent`、`dsh`、`opencode`、`gemini`、`claude`、`workbuddy`、`codex`、`openai`（OpenAI 兼容 HTTP）、`generic`（自定义 CLI）
- 原生会话恢复：`prime-agent --resume`、`dsh --session-id`、`claude --resume`、`gemini --resume`、`opencode --session`、`codex exec resume`
- **LLM 供应商**：系统/个人级管理，测试连接、动态获取模型列表、设置默认模型、编辑、刷新模型
- **Agent 默认大模型**：每个 Agent 可在下拉列表中选择「供应商 → 模型」；单聊与群聊统一生效
  - `openai` 适配器直接使用供应商 Base URL、解密后的 API Key 与模型
  - CLI/generic 适配器注入 `--model` / `{{model}}` 以及 `NEXUS_LLM_*`、`OPENAI_*` 环境变量
  - **Prime Agent**：在 `data/agent-envs/prime-agent/<providerId>/` 生成独立 `models.json` 与 `settings.json`，通过 `PRIME_AGENT_CODING_AGENT_DIR` 让任意 OpenAI 兼容供应商/模型可用；会话与运行租约隔离在该目录中，网关启动/恢复前会清理遗留的 Nexus Prime Agent 进程，租约冲突时自动清理持有者并重试一次
- **远程 Agent**：新增 Agent 选择「远程」后从好友列表选择好友，再从该好友可用的智能体中选取；运行时委托给好友智能体的适配器/模型/供应商配置
- 内置「通用大模型（`llm`）」Agent，使用 OpenAI 兼容适配器并跟随所选供应商/模型
- **智能体管理（管理员与普通用户共用同一套界面/接口，权限不同）**：
  - 统一接口 `GET/POST /api/v1/agents/manage`、`PATCH/DELETE /api/v1/agents/manage/:id`：管理员可管理全部智能体；普通用户可查看/修改自己添加的智能体以及授权给自己的共享智能体
  - 普通用户「设置 › 智能体」与管理员界面一致：可**添加本地/远程个人智能体**（远程通过好友列表选择好友及其可用智能体）、选择默认大模型、启停、查看配置 JSON、删除；创建的个人智能体强制为 `scope=user`、`owner=self`，可在单聊与群聊使用（包括自己添加的远程智能体）
  - 共享智能体不暴露内部配置；普通用户可通过「默认大模型」下拉框设置仅对自己生效的供应商/模型覆盖，通过「个人设置」设置自定义指令（最多 2000 字）或重置
  - 个人设置存 `user_agent_settings` 表（迁移 v6），接口 `GET /api/v1/agents/settings`、`PUT/DELETE /api/v1/agents/settings/:agentId`，校验授权、供应商归属（禁止他人个人供应商）与模型列表
  - 单聊与群聊运行时自动应用：个人模型覆盖优先于 Agent 默认模型；自定义指令对 OpenAI 适配器追加 system prompt，对 CLI/Prime/generic 追加 Prompt

### 工作区与版本管理
- 每用户隔离工作区 `data/workspaces/<userId>/`，带路径穿越与符号链接逃逸防护
- 浏览、上传、编辑文本、下载、移动、删除、快照
- 内容寻址快照（`sha256` 对象），支持版本恢复
- 非破坏式撤回：保留历史消息、隐藏目标节点及之后消息、恢复回复前的工作区快照，并可通过回滚点恢复原分支

### 好友与渠道
- 好友搜索、申请/接受/拒绝/删除、邀请码；渠道联系人列表
- 外部渠道：通用 Webhook、QQ 官方机器人、企业微信（入站解析 + Token 校验 + 外部群绑定到群聊 + 出站 callback）
- 渠道联系人自动加入群聊并触发智能体回复

### 语音与消息操作
- TTS：`edge-tts` 与 OpenAI 兼容 `/audio/speech`，音色列表、MP3 缓存、系统配置
- 助手回复操作区：
  - **🔊 喇叭**：播放中再次点击停止并变为 🔇，再次点击恢复播放并还原 🔊
  - **📋 复制**整条回复
  - **⑂ 分叉**：从此消息创建新会话（单聊复制到该消息为止的历史；群聊复制成员与到该消息为止的群消息并新建群聊）
  - **↩ 撤回**（所有者）
  - 最右侧显示消息时间（当天 `HH:mm:ss`，跨天带日期）

### 消息渲染
- Markdown（GFM 表格、列表、任务列表、引用、删除线、链接）
- 代码块：语言标识、语法高亮、复制按钮
- 数学公式：KaTeX（`$...$`、`$$...$$`、`\(...\)`、`\[...\]`）
- 化学符号：mhchem（`\ce{...}` / `\pu{...}`，支持裸写或公式内）
- Mermaid 图表（` ```mermaid `）懒加载渲染为 SVG
- 文件内联预览：图片、音频、视频、HTML（沙箱 iframe）、PDF、CSV/TSV 表格、JSON 格式化、Markdown/代码文本，并带下载链接

### 插件系统
- Cordis 插件化网关：业务能力拆分为内置插件，网关仅负责认证/路由/调度/插件宿主/API
- 管理员可启停内置插件并配置
- 第三方插件安装：上传单文件（`.mjs`/`.js`）、本地目录、URL、npm 包（`--ignore-scripts`）
- 运行时 `loader.create/remove` 加载/卸载，路由通过 `ctx.effect` 随插件生命周期注销
- 外部插件持久化到 SQLite，重启后自动加载启用项；示例：`examples/plugins/hello-nexus`

---

## 系统架构

```text
┌──────────────────────────────┐
│  apps/web                    │  React 19 + Vite 6 + TypeScript
│  SPA: Chat / Group / Files   │  Markdown + KaTeX/mhchem + Mermaid + 媒体预览
└──────────────┬───────────────┘
               │ REST + SSE (/api/v1, Cookie / Bearer nx_…)
┌──────────────▼───────────────┐
│  apps/gateway                │  Cordis 4 宿主 + Loader
│  HttpServer / OpenAPI / SSE  │  packages/core, packages/contracts
└──────────────┬───────────────┘
               │ 内置 Cordis 插件 (plugins/*)
┌──────────────▼─────────────────────────────────────────────────────┐
│ storage-sqlite │ auth-users │ rbac │ settings │ audit              │
│ providers │ agents │ chat │ group-chat │ files │ rollback          │
│ tts │ friends │ channels │ plugin-manager                          │
│ memory / mcp / skills / tools（预留占位）                           │
└────────────────────────────────────────────────────────────────────┘
               │
        SQLite (WAL) + 文件系统 (data/)
```

## 仓库结构

```text
apps/
  gateway/          Cordis 网关入口、OpenAPI、健康检查
  web/              React + Vite 前端（响应式 / Markdown / 媒体预览）
packages/
  contracts/        共享 TypeScript 类型
  core/             HttpServer、错误、加密、ID/时间工具、版本号
  cli/              `nexus` 启动器
plugins/            内置 Cordis 插件（20 个目录）
examples/
  plugins/hello-nexus/  第三方插件示例
tests/              集成测试
scripts/            Windows 启动守护脚本示例
```

## 快速开始

### 环境要求
- **Node.js ≥ 22.5**（使用内置 `node:sqlite`；开发环境实测 Node 25）
- **pnpm 9.x**（`packageManager` 指定 `pnpm@9.12.3`）
- 可选：本机 CLI 智能体（`prime-agent`、`dsh`、`opencode`、`gemini`、`claude`、`codebuddy`、`codex`）按需安装，缺失的 CLI 不会阻止其他功能
- 可选：`edge-tts`（`pip install edge-tts`，用于默认 TTS）

### 安装与启动

```bash
git clone https://github.com/lisheng76/nexus.git
cd nexus
pnpm install

cp .env.example .env        # 修改 NEXUS_ADMIN_PASSWORD 等
pnpm build                  # 构建前端 dist 并做网关类型检查

# 方式一：直接启动网关（默认 http://0.0.0.0:8091）
pnpm start

# 方式二：CLI 启动器
pnpm nexus

# 开发模式（两个终端）
pnpm dev:gateway            # 网关 8091（tsx watch）
pnpm dev:web                # Vite 5173，/api 代理到 8091
```

首次启动（`users` 表为空）会按 `NEXUS_ADMIN_USER` / `NEXUS_ADMIN_PASSWORD` 创建超级管理员。登录后访问 `http://localhost:8091/`。

- 健康检查：`GET /api/v1/health` 返回 `{ ok, name: "nexus", version: "1.1.0", phase: 3 }`
- OpenAPI：`GET /api/v1/openapi.json`
- 默认端口 **8091**

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NEXUS_PORT` | `8091` | HTTP 监听端口 |
| `NEXUS_HOST` | `0.0.0.0` | HTTP 监听地址 |
| `NEXUS_DATA_DIR` | `./data`（相对仓库根） | 数据目录 |
| `NEXUS_WEB_DIST` | `apps/web/dist` | 前端构建产物目录 |
| `NEXUS_ADMIN_USER` | `admin` | 首次启动创建的管理员用户名 |
| `NEXUS_ADMIN_PASSWORD` | 首次启动随机并打印一次 | 首次启动创建的管理员密码 |
| `NEXUS_SECRET` | 自动生成 `data/.nexus-secret` | AES-256-GCM 主密钥（64 位 hex 或 32 字节 base64） |
| `NEXUS_TTS_PROXY` | `http://127.0.0.1:7897` | `edge-tts` 合成代理（也可在「设置 › 语音模型」中修改） |
| `PRIME_AGENT_BASE_DIR` | `~/.prime/agent` | 物化 Prime Agent 模型配置时复用的原始 coding-agent 目录 |

## 数据目录

```text
data/
  nexus.db                  SQLite 数据库（WAL 模式）
  .nexus-secret             AES-256-GCM 主密钥（未配置 NEXUS_SECRET 时生成）
  workspaces/<userId>/      每用户工作区
  snapshots/<userId>/objects/<sha256>   内容寻址快照对象
  plugins/                  第三方插件（installed/、node_modules/、package.json）
  agent-envs/prime-agent/<providerId>/  Prime Agent 独立模型配置目录
  tts-cache/                TTS 合成缓存
```

## 智能体适配器

| 适配器 | 类型 | 说明 | 原生会话恢复 | Steer |
| --- | --- | --- | --- | --- |
| `echo` | 内置 | 回显输入，用于测试聊天/群聊链路 | 会话 ID | ✅ |
| `prime-agent` | CLI | Prime Agent（RLM Harness，流式 JSON） | `--resume` | 队列 |
| `dsh` | CLI | DeepSeek Harness（headless JSON） | `--session-id` | 队列 |
| `opencode` | CLI | OpenCode（`run --format json`） | `--session` | 队列 |
| `gemini` | CLI | Gemini CLI（`-p` 非交互） | `--resume` | 队列 |
| `claude` | CLI | Claude Code（`stream-json`） | `--resume` | 队列 |
| `workbuddy` | CLI | 腾讯 CodeBuddy CLI（`stream-json`） | `--resume` | 队列 |
| `codex` | CLI | Codex CLI（`exec --json`） | `exec resume` | 队列 |
| `openai` | HTTP | OpenAI 兼容 `/chat/completions`（SSE） | — | ✅ |
| `generic` | 自定义 CLI | `command` + `args`，支持 `{{session_id}}`、`{{model}}` 占位符、stdin/arg、text/jsonl | 由 `continueArgs` 控制 | 可配置 `steer` |

> 无状态/可重启适配器（`echo`、`openai`、`generic`）默认支持 steer：运行中发送新消息会中止当前运行并带新上下文重启。其余适配器默认排队，可通过 `config.steer` 覆盖。

## 消息渲染与交互

- 富文本：Markdown/GFM、代码高亮与复制、KaTeX、mhchem、Mermaid
- 文件块内联预览：`image/*`、`audio/*`、`video/*`、`text/html`（`sandbox=""` iframe）、`application/pdf`、CSV/TSV 表格、JSON 美化、Markdown/代码文本
- Agent 生成或修改的文件自动附加到回复后的 `file` block（`id: ws:<path>`），并同步到对应工作区
- 输入提示：
  - 单聊：`/` 选择智能体或命令；`#` 选择工作区文件
  - 群聊：`@` 选择群成员；`#` 选择群主工作区文件
- 回复操作：🔊 朗读/停止/恢复、📋 复制、⑂ 分叉会话、↩ 撤回、时间戳

## 自适应 Web UI

- 使用 `100dvh`、`viewport-fit=cover`、安全区变量、`interactive-widget=resizes-content`
- 手机端：
  - 侧边栏变为带图标的底部导航栏
  - 会话列表为单行横向滚动条，群头部压缩为「标题 + 发言方式下拉框 + ＋成员」
  - 表单单列 `minmax(0, 1fr)`，输入框 16px 字号防止 iOS 自动缩放
  - 文件表改为卡片式行布局
  - 操作按钮触控尺寸 ≥32–44px；附件/上下文 chip 横向滚动
  - 输入框自动增高
- 横屏短屏（高度 ≤560px）隐藏会话条与成员行，优先保证对话区域
- 桌面端保留侧边栏与双栏布局

## API 概览

所有接口以 `/api/v1` 开头；认证使用会话 Cookie 或 `Authorization: Bearer nx_…`。完整定义见 `/api/v1/openapi.json`。

| 分组 | 主要接口 |
| --- | --- |
| 健康/元信息 | `GET /health`、`GET /meta`、`GET /openapi.json` |
| 认证 | `POST /auth/login`、`POST /auth/register`、`POST /auth/logout`、`GET /auth/me`、`GET /auth/setup`、`GET/POST /auth/tokens`、`DELETE /auth/tokens/:id` |
| 设置 | `GET /settings`、`GET /settings/public`、`PUT /settings/profile`、`PUT /settings/preferences`、`PUT /admin/settings` |
| 用户/权限 | `GET/POST /users`、`PATCH/DELETE /users/:id`、`GET/PUT /users/:id/agents`、`GET /admin/audit` |
| 智能体 | `GET /agents`、`GET/POST /agents/manage`、`PATCH/DELETE /agents/manage/:id`、`GET /agents/settings`、`PUT/DELETE /agents/settings/:agentId`、`GET/POST /admin/agents`、`PATCH/DELETE /admin/agents/:id`、`GET /friends/:userId/agents` |
| LLM 供应商 | `GET/POST /providers`、`PATCH/DELETE /providers/:id`、`POST /providers/models`、`POST /providers/:id/test` |
| 单聊 | `GET/POST /chat/sessions`、`GET/PATCH/DELETE /chat/sessions/:id`、`GET /chat/sessions/:id/events`、`POST /chat/sessions/:id/messages`、`POST /chat/sessions/:id/attachments`、`POST /chat/sessions/:id/abort`、`POST /chat/sessions/:id/fork` |
| 群聊 | `GET/POST /groups`、`GET/PATCH/DELETE /groups/:id`、`POST/DELETE /groups/:id/members`、`GET/POST /groups/:id/messages`、`GET /groups/:id/events`、`POST /groups/:id/abort`、`POST /groups/:id/attachments`、`POST /groups/:id/fork`、`GET /groups/:id/files`、`GET /groups/:id/files/raw` |
| 回滚 | `GET /chat/sessions/:id/rollbacks`、`POST /chat/sessions/:id/messages/:messageId/rollback`、`POST /chat/sessions/:id/rollbacks/:rollbackId/restore`、对应的 `/groups/.../rollbacks` |
| 文件 | `GET /files`、`GET /files/all`、`GET /files/read`、`GET /files/raw`、`POST /files/write`、`mkdir`、`delete`、`move`、`upload`、`GET /files/snapshots` |
| 好友/渠道 | `GET /friends`、`GET /friends/search`、`POST /friends/requests`、`POST /friends/requests/:id/respond`、`DELETE /friends/:userId`、`POST/GET /friends/invites`、`POST /friends/invites/:code/accept`、`GET /channel-contacts`、`GET/POST /channels`、`POST /channels/:id/webhook?token=…`、`POST /channels/:id/bindings` |
| TTS | `GET /tts/voices`、`POST /tts/synthesize`、`GET/PUT /admin/tts` |
| 插件 | `GET /plugins`、`GET /admin/plugins/external`、`POST /admin/plugins/install`、`PATCH/DELETE /admin/plugins/:id` |

## 插件系统

内置插件位于 `plugins/*`，由 `apps/gateway/src/main.ts` 按依赖顺序通过 Cordis Loader 加载。业务插件不直接耦合网关，而是通过 Cordis 服务（`db`、`http`、`auth`、`rbac`、`agents`、`files`、`providers`、`audit` 等）协作。

第三方插件安装方式（仅管理员）：

| 方式 | 请求体 | 说明 |
| --- | --- | --- |
| 上传/粘贴代码 | `{ source: "upload", id, name?, version?, description?, code, config? }` | 单个 `.mjs`/`.js` 模块 |
| 本地目录 | `{ source: "local", path, id?, config? }` | 读取 `nexus-plugin.json` 或 `package.json`，整体复制到 `data/plugins/installed/<id>` |
| URL | `{ source: "url", url, id?, name?, version?, description?, config? }` | 拉取单个模块（≤500KB，20s 超时） |
| npm 包 | `{ source: "npm", package, id?, config? }` | `npm install --prefix data/plugins --no-save --ignore-scripts` |

插件默认导出 Cordis 插件（函数/类/对象），示例见 [`examples/plugins/hello-nexus`](examples/plugins/hello-nexus/index.mjs)：

```js
export default {
  name: "hello-nexus",
  inject: ["http"],
  apply(ctx) {
    ctx.http.get("/api/v1/hello-nexus", (rc) => {
      rc.sendJson(200, { ok: true, greeting: "Hello from an external Nexus plugin!" });
    });
  },
};
```

## 开发与测试

```bash
pnpm typecheck     # 全 workspace TypeScript 检查
pnpm build         # 前端 Vite 构建 + 网关检查
pnpm test          # 运行全部集成测试
```

测试使用临时数据目录与本地 mock 服务，覆盖：网关/认证/RBAC/插件、单聊流式/附件/适配器/隔离、好友/群聊/渠道/供应商/TTS/回滚/steer、第三方插件安装与持久化、LLM 默认模型与远程 Agent、群聊文件同步、工作区上下文/媒体文件块/会话与群聊分叉/群模式切换、切换智能体时的上下文承接、普通用户个人智能体设置隔离、共用的智能体管理接口与普通用户本地/远程 Agent 创建及单聊群聊使用。

## 安全说明

- 密码使用 Argon2id；会话 Token 仅存哈希
- API Token 使用 `nx_` 前缀且只返回一次明文；供应商 Key 以 AES-256-GCM 加密，主密钥位于 `data/.nexus-secret` 或 `NEXUS_SECRET`
- 工作区路径经过规范化、越界与符号链接逃逸检查
- HTML 文件预览使用 `sandbox=""` iframe，不执行脚本、不共享同源权限
- 第三方插件以管理员权限在网关进程内运行，请只安装可信来源
- npm 插件安装禁用生命周期脚本（`--ignore-scripts`）

## 版本记录

### v1.7.36 — 2026-12-25
- 两名或更多用户可发起纯人群通话。在线成员在任意页面点“同意”即可加入，摄像头默认关闭。
- 群成员实时传送语音和视频，可同时发言。纯人会议跳过语音识别和智能体回复。

### v1.7.35 — 2026-12-25
- 修复有噪声时单聊/群聊连续通话误识别、误打断：
  - 智能体播报中检测到声音只先压低音量，语音识别确认是有效人声后才真正打断；判定为噪声则恢复音量继续播报
  - 浊音帧过少的片段在本地直接丢弃为噪声，并自适应抬高噪声底；被识别为噪声后同样抬高噪声底
  - 播报中打断门限更高、多一帧确认
  - 服务端过滤纯语气词（嗯/啊/呃…）、单字重复、常见幻听文本及非指令单字

### v1.7.34 — 2026-12-25
- 单聊与群聊每个智能体语音回复结束时播放结束提示音：
  - 结束提示音为两声下行“咚哒”三角波提示音，与语音识别结束时的单声高频“叮”明显不同
  - 每个智能体回复播报完成后只播放一次；群聊按回复区分智能体，下一位智能体开始播报前播放结束提示音
  - 被打断、停止播报或取消音频时不播放结束提示音

### v1.7.33 — 2026-12-25
- 修复 Prime Agent 报 `No session found matching '…'`：
  - 当保存的原生会话不存在（例如上次运行失败留下的未落盘会话或会话已删除）时，自动在当前工作区新建会话并保存新会话 ID，不再中断群聊回复
  - 清理了当前群聊中 Prime Agent 的失效会话配置
  - 集成测试同时覆盖跨项目会话和缺失会话的自动恢复
- 点击挂断后立即释放麦克风占用并直接关闭通话界面返回群聊/主界面，不再等待结束请求；结束/离开请求使用 `keepalive` 后台发送

### v1.7.32 — 2026-12-25
- 通话界面新增当前语音回复智能体提示：
  - 挂断按钮左侧提示信息在语音播报时显示“正在语音回复：智能体名称”
  - 通话记录中正在语音回复的智能体名称右侧显示动态小喇叭图标
  - 群聊通话按回复区分智能体，单聊语音通话同样显示当前回复智能体与小喇叭

### v1.7.31 — 2026-12-25
- 修复 Prime Agent 在群聊中报 “session ... belongs to a different project”：
  - 当群成员保存的 Prime Agent 原生会话来自其他工作区/项目（例如从单聊复制过来）时，自动改用当前工作区新建会话并保存新的会话 ID，不再中断群聊回复
  - 清理了当前群聊中 Prime Agent 的旧跨项目会话配置
  - 集成测试覆盖 Prime Agent 跨项目会话自动恢复

### v1.7.30 — 2026-12-25
- 完善群聊实时语音/视频通话：
  - 群聊通话不再需要选择单个 Agent，直接按群设置的“顺序回复”或“并行回复”运行全部群内智能体；群聊通话界面直接复用单聊通话界面（支持语音和视频）
  - 按群内实际回复顺序输出语音：顺序回复按成员顺序播报，并行回复按实际完成顺序播报；通话记录按智能体分别展示回复气泡
  - 群聊通话与单聊一致支持打断：任一群内用户说话/打断都会中止全部进行中的智能体回复与语音，并立即开始新一轮
  - 多人参与群聊通话：群内其他用户可直接加入同一通话，使用自己的麦克风发言（带发言者名称）和摄像头；参与者语音与摄像头画面会转发给其他参与者
  - 修复多人通话中按用户区分语音序号与待处理画面，避免互相丢弃输入或串用画面

### v1.7.29 — 2026-12-25
- 全面优化连续语音通话稳定性与流畅度：
  - 语音回复不再顿挫：首句仍提前分句以快速出声，后续分句改为更长片段（逗号 12 字、缓冲 48 字）减少 TTS 请求次数；前端在上一段播放期间并行预解码下一段音频，消除段间解码空白
  - 修复“等待智能体响应一闪而过无实际响应”：智能体思考阶段（尚未播报）检测到新语音时不立即打断，等待 ASR 确认有效人声后再中止旧轮次；服务端不再在新语音刚到达时无条件中止旧轮次；错误轮次即使无文本也保留显示错误信息
  - 连续输入时最新输入优先：语音序号 seq 保证过期识别结果被丢弃；旧轮次 TTS 通过 AbortSignal 取消
  - 静音判定调整：回复中 260ms、语音模式 380ms、视频模式 520ms，减少连续说话被过早切分
  - 音频播放增加结束兜底超时，避免播放状态卡死；噪声忽略后正确恢复“思考中/播报中”状态
  - 集成测试覆盖连续多条语音输入（仅最新输入生效、旧识别结果被丢弃）

### v1.7.28 — 2026-12-24
- 优化语音通话连续多条输入时的回复速度：
  - 前端为每次语音输入附加递增序号（`seq`），服务端只处理最新输入，丢弃过期输入的识别结果，避免旧输入抢答/覆盖新回复
  - 新语音输入到达时服务端立即中止当前回复与旧轮次，不再等待旧识别或旧回复结束
  - 旧轮次在途的 TTS 合成通过 AbortSignal 立即取消（终止 edge-tts 子进程/中断 HTTP 请求），避免旧语音合成占用资源拖慢新回复
  - 结合最新输入优先 + 4 路并行 TTS + 早分句，连续输入时始终尽快回复最新内容

### v1.7.27 — 2026-12-24
- 通话界面文字内容改用与聊天界面相同的 RichText 渲染（Markdown、代码块/高亮/复制、表格、列表、链接、数学公式、Mermaid 图表等），用户与智能体气泡保持一致样式；流式回复无内容时显示“等待智能体响应…”

### v1.7.26 — 2026-12-24
- 语音设置页新增“人声识别灵敏度”滑块（0-100，默认 50 为当前默认灵敏度）：
  - 数值越高越灵敏（降低起音阈值、放宽周期性/频谱门限、减少确认帧数），越容易打断
  - 数值越低越抗环境噪声误触发（提高阈值、收紧门限、增加确认帧数）
  - 按用户个人偏好保存（`voiceSensitivity`），通话开始时读取并应用；默认 50 与原有行为完全一致

### v1.7.25 — 2026-12-24
- 修复 8 号服务器无外网/DNS 不可用时 Edge TTS 与备用 TTS 全部失败的问题：
  - 本机新增局域网代理转发器 `scripts/clash-forwarder.mjs`（`0.0.0.0:17897 → 127.0.0.1:7897`），由 `scripts/run-nexus.ps1` 守护启动，供内网服务器共享本机 Clash 出网
  - 8 号服务器 Edge TTS 代理配置为 `http://10.144.144.3:17897`，实测语音合成恢复正常（约 2 秒/段）
- 恢复 8 号服务器 Wi-Fi 配置以免连接到无外网热点产生错误默认路由

### v1.7.24 — 2026-12-24
- 修复 8 号服务器智能体一直等待响应的问题：将 8 号服务器默认智能体切换到服务器可访问的 `mymagpie_easytier` 网关（`http://10.144.144.144:3425/v1`）及 `auto/deepseek-v4.1-flash` 模型；本机默认智能体从容易超时的 `auto/deepseek-v4.1-flash-free` 切换为 `auto/deepseek-v4.1-flash`，并补齐“通用大模型”默认供应商
- 最大程度优化回复速度：
  - 回复语音分句更早：逗号/顿号 3 字即可切分，缓冲阈值从 48 字降到 24 字，TTS 并行合成提升到 4 路
  - 语音结束静音判定缩短：回复中 240ms、语音模式 280ms、视频模式 400ms
  - 修复 8 号服务器无法访问 82.157.11.229:3425 导致的 502/fetch failed 与一直等待响应

### v1.7.23 — 2026-12-24
- 挂断立即释放麦克风：挂断时先同步停止麦克风音轨并断开音频源，再执行清理与网络请求；清理流程补充断开麦克风/录音节点并关闭 AudioContext，避免挂断后麦克风仍被占用
- 提升打断灵敏度与稳定性：
  - 人声周期性阈值放宽（0.22→0.15）、回复期间频谱门限放宽（0.14/0.95），强人声 1 帧即可起音
  - 回复期间起音阈值降低，回声门控上限封顶并限制回声系数学习步长，避免偶发杂音/回声探测把系数抬高后长期无法打断
  - 非连续人声帧不再立即清零计数（逐帧衰减），人声起音更稳定；静音探测确认时间缩短到 300ms，人声判定降低对音量比例的要求
  - 回声标定帧数缩短到 6 帧（约 300ms），环境噪声探测后的噪声基线封顶并加快安静时回落

### v1.7.22 — 2026-12-24
- 识别到人声且智能体开始工作时播放一声短暂的“叮”（约 0.13 秒，C6 音），随后立即播报回复语音，用于确认通话链路正在正常工作
- 提示音由浏览器 Web Audio 实时合成，不依赖网络或额外音频资源；每次新轮次开始（`turn_start`）响一次，不阻塞 TTS 合成与播放

### v1.7.21 — 2026-12-24
- 改善手机熄屏/切后台后的通话可用性：
  - 通话期间自动申请 Screen Wake Lock 保持屏幕常亮，页面重新可见时自动重新申请，挂断/结束时释放；新增“屏幕常亮”按钮与不支持/申请失败提示
  - WebSocket 增加 20 秒心跳保活与断线自动重连，重连后同步会话记录与状态；重新可见时恢复 AudioContext 并立即重连
  - 移动端页面触发 pagehide（锁屏/切后台）时不再主动结束通话，解锁返回后可继续（超时未返回由服务端空闲超时清理）
  - 浏览器限制说明：手机物理熄屏后系统会暂停网页麦克风与播放，网页只能通过保持屏幕常亮规避；真正锁屏后台通话需要原生 App（Android 前台服务 / iOS CallKit 音频后台）

### v1.7.20 — 2026-12-24
- 修复手机端外界杂音误触发打断的问题：
  - 人声起音增加周期性（基音自相关）校验：正常人声在 80-600 采样延迟范围存在明显周期性峰值，风扇/空调/白噪/键盘等杂音周期性低，直接排除
  - 静音探测确认阶段按帧累计“周期性人声帧”，至少 2 帧周期性语音才判定为真人打断；持续非周期噪音判定为环境噪声，不再打断并抬高噪声基线抑制重复触发
  - 回复期间频谱门限回调到更合理的范围，避免宽带杂音轻易通过；录音有效人声阈值使用起音时锁定的稳定基线，防止环境噪声上升导致语音被提前截断

### v1.7.19 — 2026-12-24
- 进一步完善手机端回声拖尾防护：助手播报结束后的短回声期内延长起音确认帧数，移动端即使首次标定未完成也会走静音探测确认，避免播报结束后的回声称谓被当作新语音

### v1.7.18 — 2026-12-24
- 彻底修复手机端语音通话时助手被自己回复声音打断的问题：
  - 输出参考改成滚动窗口最大值，覆盖移动端音频延迟、TTS 停顿与播报结束后的回声拖尾
  - 移动端/存在回声时采用“静音探测”确认：检测到疑似人声起音先把播放降到极低音量约 0.3 秒，若此时麦克风能量消失则判定为自身回声，立即恢复播放且不打断；若人声持续存在才真正打断并发送 barge（预录窗口扩大到 0.7 秒保证起音完整）
  - 探测确认回声后自动更新回声系数，后续回复直接通过回声门控过滤，避免反复探测
  - PC 端回声消除良好且无回声时仍保持即时打断，不增加延迟

### v1.7.17 — 2026-12-24
- 修复 OpenCode 等工具型智能体偶发朗读思考过程的问题：
  - OpenCode CLI 调用增加 `--thinking`，让模型思考进入独立 `reasoning` 事件而非混入文本
  - 实时通话对工具型智能体的待播报文本增加推理内容过滤：识别并丢弃英文元思考内容（如 “The user is saying… / I should… / Let me…”）以及 `<think>` 块，只朗读真正面向用户的回答；中英文正常回答不受影响

### v1.7.16 — 2026-12-24
- 修复手机端语音通话时助手回复声音被自己的声音打断的问题：
  - 新增输出参考回声门控：分析助手实际播放音频的实时电平，通话首次播放音频时标定麦克风拾取到的回声比例，之后回复期间按“预期回声 × 安全系数”动态抬高起音阈值，避免手机扬声器回声误触发打断
  - PC 端回声消除良好时标定比例接近 0，打断灵敏度保持不变；入耳/扬声器回声较大时只屏蔽自身回声，正常近场人声仍可触发
  - 麦克风权限降级重试也保留 echoCancellation / noiseSuppression / autoGainControl，避免手机设备变化后失去回声消除

### v1.7.15 — 2026-12-23
- 修复浏览器/代理异常断开连接时（如 TLS 握手或请求中途 reset）触发未捕获 `ECONNRESET` 导致网关进程崩溃、无法登录的问题
  - HTTP/HTTPS 复用端口在原始 socket 接入时立即注册 error 处理，TLS/HTTP server 增加 clientError/tlsClientError 兜底，请求/响应流也忽略客户端中断错误
- 8 号服务器改为守护循环启动，网关退出后自动重启，避免服务中断导致无法登录

### v1.7.14 — 2026-12-23
- 修复服务器无法稳定连接 `speech.platform.bing.com`（连接被重置）导致“语音合成失败”的问题：Edge TTS 重试全部失败后自动回退到国内可访问的百度翻译 TTS（HTTPS 直接返回 MP3，支持长文本分段），回复语音不再中断
- 过滤无实际可朗读内容（仅标点/符号/Markdown）的片段，不再提示“语音合成失败：没有可朗读的文本”

### v1.7.13 — 2026-12-23
- 提升语音回复过程中打断的稳定性与成功率：
  - 回复期间的人声起音阈值进一步降低并自适应环境噪声，频谱门限放宽，安静/被回声消除衰减的人声也能触发打断
  - 录音“有效人声”判定与起音判定使用同一灵敏度，避免小声人声被误判为静音而提前截断新语音
  - 修复队列切换间隙 `audioPlayingRef` 提前清零、以及 `turn_end`/`status idle` 在音频仍播放时把阶段误设为空闲导致漏触发打断的问题
  - 打断时记录所有正在播放/排队/活动轮次 ID 为忽略，彻底防止旧回复残留音频回灌
- 同步修复本地模型下载中断时半成品被误判已下载（存在非空临时下载目录视为未完成）

### v1.7.12 — 2026-12-23
- 重做回复过程中的实时打断（barge-in）：
  - 前端人声检测更快：VAD 轮询 50ms、频谱平滑系数降低；助手思考/播报期间不再用环境噪声基线抬高阈值，并对强人声 1 帧（约 50ms）触发打断；打断时立即停止并丢弃旧回复音频、发送 barge 信号
  - 后端打断立即结束旧轮次并取消旧 TTS，不再等待旧 Agent 进程退出；会话/群聊允许新实时消息抢占旧运行（旧运行被中止且旧事件按 runId 丢弃），新内容到达后立即开始新回复，避免 `RUN_IN_PROGRESS` 报错和数秒阻塞
  - 静音判定缩短：回复中约 0.3 秒、语音模式约 0.32 秒、视频模式约 0.5 秒
- 集成测试覆盖 barge 后新轮次立即开始、旧轮次中止状态与输出隔离

### v1.7.11 — 2026-12-23
- 彻底修复服务器（Windows/Linux）试听 TTS 与语音识别测试不可用的问题：
  - Edge TTS 自动探测代理是否可用，代理未监听时自动改走直连；本地命令缺失时自动使用虚拟环境或 Python 模块执行，并在失败后回退直连重试
  - 修复默认 TTS/模型下载代理在非 Windows 环境硬编码 `127.0.0.1:7897` 的问题；模型下载同样自动跳过不可用代理
  - 本地语音 Python 运行环境自动创建与依赖安装（自动选择已带 torch 等重型依赖的 Python 基底，并将 `edge-tts` 纳入 requirements），首次下载本地模型/首次本地识别/合成时自动完成，不再需要手动装环境
  - 下载器不再把 `._____temp` 等隐藏临时目录误判为模型已下载；未下载模型会显示真实状态并可直接重新下载
  - 设置页显示本地运行环境状态与 Python 路径；试听 TTS 增加合成中状态与清晰错误信息，语音识别测试错误提示更明确

### v1.7.10 — 2026-12-23
- edge-tts 增加自动重试与备用音色重试（间隔退避），减少偶发 `IncompleteAudio`/连接被中断（close code 1006）导致的语音合成失败
- 回复过程中检测到人声后立即本地停止旧播报并发送打断信号，起音确认缩短为 2 帧（约 0.12 秒）、VAD 轮询 60ms；回复中静音阈值缩短到 0.25 秒，语音模式 0.35 秒、视频模式 0.6 秒，以最快速度开始新回复

### v1.7.9 — 2026-12-23
- 提升人声识别后的回复速度：本地 ASR 模型在网关启动、模型下载完成及切换识别引擎时后台预热，避免首次调用冷启动等待
- 本地识别默认优先使用已下载的 SenseVoice（否则 Faster Whisper）；缩短语音模式静音判定（约 0.4 秒）和起音确认帧数，人声结束更快发送识别
- 回复过程中检测到高置信人声时立即发送打断信号，提前停止旧播报并中止旧 Agent 运行；语音/视频回复期间静音判定进一步缩短到约 0.3 秒，加快新一轮回复
- 实时通话 TTS 并行合成并发数提升到 3 路，多句回复首段/整体语音更快播放

### v1.7.8 — 2026-12-23
- 修复选择 SenseVoice 时仍使用 faster-whisper 模型目录导致本地引擎退出的问题：本地 ASR 模型按当前引擎校验/过滤，模型不匹配时自动回退到该引擎默认模型；本地 ASR 模型未下载时自动开始下载并提示；补充 `kaldi-native-fbank` 依赖并让 SenseVoice 显式使用 CPU 运行
- 优化“语音识别测试”：直接使用表单当前选择的识别方案/模型（无需先保存）、显示实时录音计时与“停止并识别”、支持上传音频文件测试，结果展示实际使用的供应商/模型/耗时与错误信息
- 实时通话默认进入语音模式，摄像头默认关闭且不请求摄像头权限；点击“开启摄像头”后才打开摄像头并开始画面理解

### v1.7.7 — 2026-12-23
- 增强实时通话人声检测：基于频谱能量分布（100–4000Hz 人声频段占比 + 谱平坦度）与自适应背景噪声底、持续帧判定，过滤风扇/敲击/环境杂音等非人声
- 只有服务端 ASR 确认识别到有效人声后才打断当前回复并开始新一轮；未识别人声时自动忽略并恢复播报音量，不会因杂音中断
- 检测到说话时暂时压低 Agent 播报音量（ducking）而非立即中止，确认人声后立即取消旧语音并回复

### v1.7.6 — 2026-12-23
- 移除聊天/群聊顶部“实时语音视频 · Agent · 进入通话”信息栏，界面更简洁
- 将“进入通话/发起实时通话”按钮移至发送按钮右侧，统一改名为“通话”

### v1.7.5 — 2026-12-23
- 实时通话字幕区域自动滚动到最新内容：用户转写、Agent 流式回复、状态与警告更新时始终显示最新字幕
- 点击“挂断”后立即停止音视频并关闭通话面板，直接返回主界面/原聊天页面

### v1.7.4 — 2026-12-23
- 修复 edge-tts 偶发 `NoAudioReceived`/无音频错误：自动清洗不可朗读符号（如 ℃/℉/emoji），使用备用音色重试，并过滤纯符号片段；`<think>`/`<thinking>` 思考块不再朗读
- 修复推理型工具智能体（OpenCode、WorkBuddy 等）朗读思考过程的问题：工具调用前的过程性文本不播报，工具调用开始会取消该轮未播报语音，只播报工具结束后的最终回答
- faster-whisper / SenseVoice 中文识别结果强制转换为简体中文（新增 zhconv 依赖），并增加简体中文提示词
- 修复语音识别丢失第一个字：麦克风改为连续 PCM 采集并保留约 0.5 秒预录音（pre-roll），VAD 触发时自动附带语音起始前的音频，以 16k 单声道 WAV 发送

### v1.7.3 — 2026-12-23
- 实时通话 TTS 支持多句并行合成（最多 2 路并发）并按顺序播报，显著缩短长回复的语音总等待时间；打断时立即丢弃未播报结果

### v1.7.2 — 2026-12-23
- 修复 TTS 配置 Base URL 已包含 `/audio/speech` 时重复拼接导致 404 的问题：读取/保存及合成请求均自动规范化 Base URL；默认 TTS 方案按全局默认供应商生效（默认 Edge TTS），实时通话合成失败时自动降级到 Edge TTS，确保语音稳定可用
- 提高语音回复速度：文本分块在逗号/短句处更早触发 TTS，非流式 Agent 回复也按短句切分合成；关闭视频后进入“语音通话模式”，停止视频采集与画面理解，缩短静音判定时间（约 0.55s）并精简通话界面
- 实时通话新增“切换摄像头”按钮，支持移动端前后置摄像头切换及多摄像头设备轮换；前置画面镜像、后置画面正常显示

### v1.7.1 — 2026-12-23
- 网关默认在同一监听端口复用 HTTP 与 HTTPS：自动生成包含本机 IP/主机名的自签证书（`<data>/tls`），无需额外端口或反向代理即可用 `https://<当前访问地址>:<NEXUS_PORT>/` 访问；也支持通过 `NEXUS_TLS_CERT` / `NEXUS_TLS_KEY` 配置正式证书，`NEXUS_TLS_DISABLED=1` 可关闭
- 修复通过非 HTTPS 地址访问时无法使用麦克风/摄像头的问题：实时通话在检测到非安全上下文时给出明确提示和“打开 HTTPS 地址”按钮，点击后使用同端口 HTTPS（首次需信任自签证书）即可正常授权麦克风和摄像头
- 公网转发/反向代理保持 TCP 透传或 HTTPS 终止均可工作；WebSocket 在 HTTPS 下自动使用 `wss://`

### v1.7.0 — 2026-12-23
- 新增内置“实时通话”插件：在单聊/群聊中发起浏览器与 Agent 的实时语音视频通话，支持 VAD 免打扰对话、说话打断、逐句语音播报并同步显示文字；群聊一次只呼叫选定 Agent，通话期间锁定会话，转写和产物写入原会话/群聊
- 实时传输采用同源 WebSocket（无需 WebRTC/TURN），失败时自动降级 HTTP 流式通道；前端与 WebSocket 地址均基于当前访问地址推导，不硬编码公网域名或端口，支持 HTTPS 反向代理与移动端
- 视频支持本地摄像头预览、每轮自动附带当前画面及“看当前画面”按钮；视觉理解跟随被呼叫 Agent 的 Nexus LLM 配置，先由该模型理解画面再注入 Agent，失败时降级提示不阻断语音
- “语音模型”设置页改为所有登录用户可见：个人区支持 TTS 供应商/音色、自定义 OpenAI 兼容 TTS/STT API、录制开关、默认麦克风/摄像头；管理员区支持全局 TTS/STT API、实时通话时长/静音超时、录制策略、模型目录/代理/Python 路径
- 本地语音引擎管理：支持一键安装独立 Python 依赖、下载/删除 Faster Whisper（base/small/medium）、SenseVoice、CosyVoice2 模型，自动启动常驻本地 worker；默认本地 ASR 为 Faster Whisper small，支持个人自定义 API 优先于全局与内置方案
- 通话录制：个人设置默认关闭自动保存，管理员可强制关闭；开启后按浏览器能力自适应 WebM/MP4 保存摄像头画面与用户+Agent 混音，文件仅发起人可下载；默认不落盘原始音视频

### v1.6.12 — 2026-12-23
- 优化大模型供应商设置界面的供应商列表显示：压缩桌面端表格行高与操作按钮尺寸，Base URL 超长时省略、操作按钮保持单行排列
- 窄屏和移动端下自动切换为紧凑卡片布局，避免供应商列表横向滚动，并保持默认模型、模型数量、范围/Key 与操作按钮清晰可用

### v1.6.11 — 2026-12-23
- 修复 OpenCode 智能体选择自定义 Nexus 供应商/模型时提示 `Model unavailable` 的问题：改用独立 standalone 进程和隔离配置目录，确保注入的供应商配置生效
- 修复 WorkBuddy（CodeBuddy CLI）智能体选择自定义 Nexus 供应商/模型时报模型不支持的问题：自动注入项目级 `.codebuddy/models.json`，将所选供应商/模型映射为 OpenAI 兼容自定义模型
- 大模型供应商“测试”现在会实际向所选默认模型发起一次 `chat/completions` 请求，不再只检查 `/models` 列表

### v1.6.10 — 2026-12-23
- 彻底解决智能体响应慢/长时间无回复：不再整段串行 Agent 执行，改为每个会话/群聊使用独立执行工作区，生成文件在会话内隔离检测后合并回用户工作区
- 远程 Agent 工作区按会话隔离，不再按设备串行阻塞
- 快照/文件扫描跳过 Python 虚拟环境（含自定义命名的 `.venv_*`）、`node_modules` 等依赖目录；文件哈希增加缓存，生成文件检测改用轻量元数据扫描
- 聊天/群聊运行前同步工作区时对虚拟环境建立目录联接，保证脚本可用且不参与扫描
- 服务重启自动将遗留的 streaming 消息标记为中断错误
- 新增 `phase24` 响应速度与卡死会话隔离测试

### v1.6.9 — 2026-12-23
- 修复同时运行的会话（单聊/群聊）生成图片或文件时互相串到对方回复的问题：同一用户共享工作区的 Agent 执行、生成文件检测、快照与回滚现在按工作区串行执行；远程 Agent 调用按目标设备串行，避免远程工作区交叉污染
- 清理开发阶段标识：移除界面与 API 中的 Phase 1/2/3、阶段列、`phase` 字段及 `NEXUS_PHASE`，将 `SettingsPhase2.tsx` 重命名为 `SettingsSections.tsx`
- 新增 `phase23` 并发隔离集成测试

### v1.6.8 — 2026-12-23
- 超级管理员“用户与权限”可管理所有接入 Nexus 设备的用户：用户列表左侧第一列新增“设备名称”，支持跨设备创建用户、修改角色/状态、删除及分配 Agent 权限
- 修复“分配 Agent 权限”弹窗中长 ID 的远程智能体复选框被挤压隐藏/无法点击的问题，移动端可正常勾选并保存授权
- 确认并补充测试：超级管理员可直接将远程智能体分配给普通用户；管理员可为手动添加的远程智能体分配用户

### v1.6.7 — 2026-12-23
- 修复设备互联列表中残留大量已下线测试/历史设备的问题：内嵌中继自动清理长时间无心跳的设备，本机同步时下线并移除过期中继设备及其代理智能体/全局供应商镜像
- 测试进程不再默认连接生产内置中继，避免测试设备污染设备列表
- 新增 `phase22` 集成测试覆盖中继过期清理与本地设备列表清理

### v1.6.6 — 2026-12-22
- 修复 Claude Code 在配置全局大模型后仍返回空回复的问题：本地桥接未产出内容时自动改用 Nexus 全局大模型直连回复

### v1.6.5 — 2026-12-22
- Claude Code 与 OpenCode 智能体配置默认全局大模型后，自动通过 Nexus 全局供应商调用，不再依赖各自 CLI 的本地账号/模型配置
- 新增内置 Anthropic 兼容桥接与 OpenCode 自定义供应商配置注入；CLI 执行失败时返回明确错误信息而非空回复
- 新增 `phase21` 集成测试覆盖 Claude/OpenCode 经 Nexus 全局供应商回复

### v1.6.4 — 2026-12-22
- 全局（系统级）大模型供应商自动同步到其他联网 Nexus 设备，跨设备智能体可直接选择并使用
- 供应商启用/禁用、模型、Base URL、API Key 修改与删除会同步；跨设备供应商在使用时标注来源设备
- 集成测试补充跨设备全局供应商鉴权调用与同步/停用/删除验证

### v1.6.3 — 2026-12-22
- 修复手机版选择智能体下拉框无法滑动的问题：菜单内部滚动时不再触发关闭，并启用触摸滚动

### v1.6.2 — 2026-12-22
- 任意 Nexus 实例内置可选中继端点（`/api/register`、`/api/devices`、`/api/forward`、`/api/inbox`、`/health`），无需单独部署也可作为中继服务器
- 默认中继地址调整为 `http://82.157.11.229:8090/`
- 自动清理超过 60 秒未活跃的局域网发现测试设备，保持设备列表干净

### v1.6.1 — 2026-12-22
- 修复跨设备局域网发现地址选择与手工设备地址被覆盖问题，优先使用 10.x 局域网地址
- 跨设备文件同步改为仅同步本次消息引用的文件，支持大文件分块/分批传输，降低跨机延迟
- 修复大工作区同步触发 4MB 请求体限制导致远程智能体调用超时的问题

### v1.6.0 — 2026-12-22
- 新增 `apps/relay`（WebSocket/HTTP 轻量中继，不持久化内容；默认 `http://82.157.11.229:40963/` 可配置）与「设备互联」设置页，支持设备 Token 查看/重置/吊销、手动地址+Token/邀请串直连
- 多台 Nexus 同中继自动发现互联，设备间签名鉴权与端到端加密转发；中继断网后支持局域网发现、直连缓存和手动 Token 直连
- 新增三级角色（超级管理员/管理员/普通用户）；超级管理员按“先选设备、再选智能体”管理所有连入设备智能体，支持增删改、启停、默认模型、别名、单聊/群聊流式调用
- 跨设备单聊/群聊文件双向同步与冲突副本保留；远程设备离线/不可用时明确报错
- 保留并扩展好友功能：支持跨设备邀请串与“先选设备再搜索用户”好友请求、双向同步、离线重试，可绑定跨设备好友的智能体作为远程 Agent
- 新增集成测试 `phase20` 覆盖中继发现、远程管理、远程执行与文件同步、断中继直连、手动 Token、角色授权和跨设备好友

### v1.5.5 — 2026-12-22
- 群聊运行中时，群聊名称旁显示与单聊一致的蓝色闪烁运行灯；运行结束后自动消失

### v1.5.4 — 2026-12-22
- 群聊「顺序发言 / 并行回答」下拉框改为与「选择成员」一致的紧凑自定义下拉菜单，不再弹出系统原生大号选择器

### v1.5.3 — 2026-12-22
- 群聊「顺序发言 / 并行回答」下拉框字号与旁边「＋成员」按钮一致
- 群聊中 `@` 指定智能体时仅被提及的智能体回复；未 `@` 任何智能体时按「顺序发言 / 并行回答」模式由全部智能体回复

### v1.5.2 — 2026-12-22
- 聊天或群聊处于运行中时，侧边栏 / 底部导航中对应「聊天」或「群聊」按钮的图标闪烁提示；运行结束后自动停止闪烁

### v1.5.1 — 2026-12-22
- 修复匿名分享会话中图片等附件无法显示的问题：分享页面现在支持匿名加载并渲染会话内引用的文件（图片、音视频、PDF、HTML、文本预览与下载）
- 分享接口仅允许访问该会话消息中实际引用的文件，未引用文件仍不可访问；取消分享或删除会话后文件链接同步失效

### v1.5.0 — 2026-12-22
- 单聊历史会话标题支持操作菜单：置顶、分享、改名、归档、删除
- 可切换查看已归档会话并取消归档
- 分享会话生成匿名只读链接 `/share/chat/<token>`，无需登录即可查看；支持复制链接与取消分享（链接立即失效）

### v1.4.9 — 2026-12-22
- 「常规与个人设置」新增单聊待选信息开关，可开启或关闭输入框聚焦时的推荐提问
- 可设置单聊待选信息显示条数（1–5 条），默认显示 1 条

### v1.4.8 — 2026-12-22
- Agent（本地 / 远程）列表移除操作列的「别名」按钮，在「名称」列后新增「别名」列，可直接输入并自动保存（失焦或回车）
- 别名保存后单聊、群聊、成员列表、@ 提及、智能体下拉与授权列表等位置均优先显示别名
- Agent 列表外观更紧凑；手机端自动转为紧凑卡片布局，无需左右滑动即可完整显示所有列

### v1.4.7 — 2026-12-22
- 群聊「成员已添加」提示信息 5 秒后自动关闭

### v1.4.6 — 2026-12-22
- 单聊智能体下拉框与群聊添加成员下拉框改为自定义紧凑下拉菜单，不再使用系统原生大号选择器
- 下拉菜单项高度约 28px、字号 13px、圆角小菜单，超出时内部滚动；支持点击外部/Esc 关闭、自动上下定位

### v1.4.5 — 2026-12-22
- 基于 v1.4.2 回退 v1.4.3/v1.4.4 的 DeepSeek Harness 插件市场相关功能
- 单聊智能体下拉框、群聊添加成员下拉框，以及单聊 `/` 与群聊 `@` 智能体选择候选列表均更紧凑（更小字号/内边距/高度）

### v1.4.2 — 2026-12-22
- 单聊/群聊复制按钮：确保只复制当前这一条智能体回复的正文（不包含思考/工具调用，也不包含其他消息），并优化手机端非安全 HTTP 环境下的复制回退（固定 1px 透明 textarea + `execCommand('copy')`）
- 移除自动发现列表中的失效条目（GitHub Copilot CLI、Open Interpreter），并自动清理旧版本残留的对应系统智能体（无会话时删除，有会话时禁用）
- 实测通过的本机智能体：Echo、Prime Agent、Pi、Aider、DeepSeek Harness、OpenCode、Gemini CLI、Claude Code、WorkBuddy Code、Codex

### v1.4.1 — 2026-12-22
- 修复 Aider 适配器在 Windows 下因 GBK 编码无法输出 `►` 等字符而报 `UnicodeEncodeError` 的问题：强制 `PYTHONIOENCODING=utf-8` / `PYTHONUTF8=1` / `TERM=xterm-256color`
- Aider 运行在临时 `subst` 虚拟盘根目录（工作区内容原样映射），避免其向上发现 Nexus 应用仓库 `.git` 而误用仓库根目录；其历史文件改写到临时目录并在运行后清理
- 过滤 Aider 启动提示与思考块，只输出 `ANSWER` 后的回答内容
- 修复单聊/群聊回复旁复制按钮无法复制的问题：新增 `clipboard.ts`，在非安全上下文（HTTP 局域网/手机浏览器）下自动回退到隐藏 textarea + `execCommand('copy')`，并在复制成功/失败时显示对应状态

### v1.4.0 — 2026-12-22
- 智能体设置界面新增「别名」设置（仅对当前用户生效）：在单聊智能体选择器、会话列表、`/agent` 列表、消息发送者标题、群成员标签、`@` 补全与群聊智能体回复名称中优先显示用户设置的别名
- 群聊 `@` 提及支持使用智能体别名匹配（仅当前用户自己的别名生效）
- 超级管理员可在「设置 → 系统设置」设置项目名称（默认 `Nexus`），同步显示在顶部栏、登录页和浏览器标题
- 本机智能体自动发现：新增 Pi、Aider 适配器，并扩展搜索 PATH 之外的常见安装目录（`~/.local/bin`、`~/.pi/agent/bin`、`~/.bun/bin`、`~/.cargo/bin`、AppData npm、pipx、Python Scripts、WinGet Links 等）；每 30 秒自动重扫，新安装的常见智能体（Pi、Aider、Qwen Code、Crush、Cursor Agent、Copilot CLI、Open Interpreter 等）会自动加入列表，管理员也可在 Agent 列表点击「扫描本机智能体」或调用 `POST /api/v1/admin/agents/discover`
- 数据库新增 `user_agent_settings.alias` 字段（自动迁移）；新增 `tests/phase16.integration.test.mjs`、`tests/phase17.integration.test.mjs`

### v1.3.9 — 2026-12-22
- 群聊仅在消息中 `@` 选中（提及）的智能体才回复；未 `@` 任何智能体时不会自动回复
- 支持按智能体显示名（含去除空格后的名称，匹配前端 `@` 补全插入）或智能体 ID 提及；同时 `@` 多个智能体时这些智能体都回复
- 群聊输入框占位提示更新为「发送群消息（@ 智能体才会回复，# 文件）」
- 新增 `tests/phase15.integration.test.mjs`

### v1.3.8 — 2026-12-22
- 单聊候选提问交互调整：点击右侧 `→` 箭头直接发送该候选内容；点击候选条目的文字区域则填入输入框继续编辑
- 单聊与群聊消息操作调整：分叉 `⑂`、撤回 `↩` 图标移至用户输入消息下方，并为用户消息新增复制图标；智能体/助手回复保留朗读与复制
- 撤回支持用户消息：撤回用户消息会同时隐藏该轮用户输入及其后回复，并恢复该轮之前的文件版本；可从回滚点恢复
- 新增 `tests/phase14.integration.test.mjs`

### v1.3.7 — 2026-12-22
- 单聊候选提问仅在输入框获得焦点时显示，输入框失去焦点后隐藏

### v1.3.6 — 2026-12-22
- 修复单聊候选提问点击右侧 `→` 后误发送的问题：点击箭头只把内容填入输入框（不自动发送），阻止事件冒泡/默认行为，并在填入后 600ms 内忽略 Enter 以防手机键盘误触发

### v1.3.5 — 2026-12-22
- TTS 语音朗读提速：长回复按句子分块合成并边播边预取下一块，点击小喇叭后首句更快开始播放（不再等整篇合成完）
- 朗读前清理 Markdown/富文本格式符号（`#`、`*`、反引号、`>`、`|`、`~`、`$`、列表符号、链接 URL、代码块、LaTeX 符号、emoji 等），TTS 提供方与缓存均使用清理后的纯文本
- 新增 `apps/web/src/speech-text.ts` 与 `tests/phase13.integration.test.mjs`

### v1.3.4 — 2026-12-22
- 系统管理员在「设置 → 系统设置」中可检查版本更新（显示当前/最新版本、提交、发布页与更新内容），并一键升级到最新版本（拉取最新 Git 标签、按需安装依赖、构建前端后自动重启）
- 系统管理员可在「设置 → 系统设置」中一键重启 Nexus 服务（短暂中断后自动恢复）
- 新增接口 `GET /api/v1/admin/system/update`、`POST /api/v1/admin/system/upgrade`、`POST /api/v1/admin/system/restart` 及集成测试 `tests/phase12.integration.test.mjs`

### v1.3.3 — 2026-12-22
- 单聊输入框字体与占位提示字号缩小；手机端单聊输入框与发送/停止/附件按钮统一为 38px 高（多行输入时仍自动增高）
- 手机端顶部会话条高度收紧：智能体选择框、新会话按钮与会话标题卡片统一 38px 高
- 输入框上方根据当前对话上下文列出 3 条可能的后续提问（配置了 LLM 供应商时由模型生成，否则使用本地启发式建议）；每条后跟 `→` 箭头按钮，点击后内容填入输入框（不自动发送）；不点击箭头可直接自行输入

### v1.3.2 — 2026-12-22
- 单聊切换智能体后的提示条 10 秒后自动关闭（也可手动点击关闭）

### v1.3.1 — 2026-12-22
- 移除 Agent 适配器默认 600 秒超时（不再出现 `nexus timeout`）；长任务可长时间运行，需要限制时可通过 `config.timeoutSeconds` 显式配置
- 运行中的会话在标题旁显示蓝色闪烁圆点，替换原来的「运行中」文字
- 移动端底部导航按钮缩小；群聊顶部成员标签（含智能体）的移除 `×` 按钮在手机端始终可见可点
- 共 11 个集成测试文件全部通过

### v1.3.0 — 2026-12-22
- 管理员与普通用户共用同一套智能体管理界面（`AgentsTab`）与统一管理接口 `/api/v1/agents/manage`，仅权限不同
- 普通用户可添加本地/远程个人智能体（远程选择好友及其可用智能体），可修改名称/默认大模型/启停/配置/删除自己的智能体；共享智能体仅可设置个人模型覆盖与自定义指令
- 普通用户添加的远程智能体可在单聊与群聊中使用；补齐个人 Agent 删除时清理关联会话/群成员/状态
- 管理员 `/api/v1/admin/agents` 保持兼容；个人设置接口仍为 `/api/v1/agents/settings`
- 新增 `tests/phase10.integration.test.mjs`（共用管理接口、权限边界、用户本地/远程 Agent 单聊群聊），共 11 个测试文件全部通过

### v1.2.0 — 2026-12-22
- 普通用户新增「设置 › 智能体」：可对管理员授权给自己的智能体设置个人默认大模型（系统/个人供应商）与自定义指令，仅对本人生效
- 运行时自动应用个人模型覆盖与自定义指令（单聊、群聊）；新增 `user_agent_settings` 表（迁移 v6）及 `GET/PUT/DELETE /api/v1/agents/settings` 接口
- 设置接口不返回 Agent 内部配置，校验授权与供应商归属（不能使用他人个人供应商）
- 新增 `tests/phase9.integration.test.mjs`（普通用户个人设置与隔离），共 10 个测试文件全部通过

### v1.1.1 — 2026-12-22
- 修复单聊顶部下拉菜单/斜杠菜单切换智能体：切换后保留当前会话消息，后续消息携带原对话上下文继续聊天（修复用户消息未进入历史上下文的问题）
- Prime Agent 会话/租约隔离到 `data/agent-envs/prime-agent/<providerId>/`，自动迁移已有会话文件；网关启动/恢复前清理遗留 Nexus Prime Agent 进程，租约冲突自动清理持有者并重试
- 响应式样式与群聊顶部发言方式下拉框、移动端表单/文件表优化随 v1.1.0 发布后继续完善
- 新增 `tests/phase8.integration.test.mjs`（切换智能体上下文承接），共 9 个测试文件全部通过

### v1.1.0 — 2026-12-22
- 响应式 Web UI 全面改造：移动端底部导航、单行会话条、群模式下拉框始终可见、输入框自动增高、表单溢出修复、卡片式文件表、横屏优化
- 富消息渲染：Markdown/GFM、代码高亮 + 复制、KaTeX、mhchem、Mermaid、媒体/网页/PDF/文本文件预览
- 交互增强：单聊 `/` 智能体与命令、单聊/群聊 `#` 工作区上下文、群聊 `@` 成员选择、TTS 播放切换、复制/分叉/撤回/时间戳
- LLM 供应商默认模型与 Agent 级别模型选择；Prime Agent 供应商配置物化
- 远程 Agent（好友 + 好友智能体委托执行）
- 群聊生成文件同步到所有成员工作区并纳入版本快照
- 群聊模式下拉框即时切换；会话/群聊分叉接口；工作区与群文件访问接口
- 新增集成测试 `phase7`，共 8 个测试文件全部通过

### v1.0.0 — 2026-12-21
- Cordis 网关、SQLite WAL、认证/RBAC、设置、审计、插件管理、OpenAPI、基础 Web UI
- 单聊 SSE、附件、工作区文件与快照、Agent 适配器
- 好友、群聊、渠道 Webhook、TTS、LLM 供应商、steer/队列、非破坏式回滚
- 第三方 Cordis 插件安装/启停/卸载与运行时路由生命周期

## 当前限制

- `memory`、`mcp`、`skills`、`tools` 插件目前为预留占位，尚未提供完整 UI/功能
- 外部渠道出站消息为 best-effort callback；个人号逆向登录不在范围内
- CLI 智能体能否使用任意 OpenAI 兼容供应商取决于对应 CLI 本身能力；`openai` 适配器、内置 `llm` Agent 与 Prime Agent 已由 Nexus 完整接入
- 群聊回滚目前恢复群主工作区快照；成员工作区中的生成文件快照可在文件页查看与使用
