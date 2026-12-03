# ArchFlow

**面向个人开发者的 AI 架构设计工作台。** ArchFlow 帮助用户把自然语言描述的项目需求逐步整理为架构方案，并通过对话与可视化画布持续完善、保存和回看设计结果。

## 项目概览

ArchFlow 面向正在学习系统设计的学生、独立开发者及小型项目负责人。用户可以从一个初步想法开始，在助手追问和整理约束后生成架构图，再通过对话或画布调整方案。

项目以单个所有者管理项目为边界，重点解决架构方案的形成与迭代，不包含多人协作和实时共同编辑。

## 核心能力

- **需求梳理**：围绕项目目标和已知约束进行对话；信息不足时先澄清，再继续当前任务。
- **架构设计**：生成架构图、解释指定版本，并在已支持的范围内定向修改图。
- **可视化编辑**：在画布上查看、拖动和布局节点；草稿按版本保存，避免较旧结果覆盖新修改。
- **方案沉淀**：将画布保存为项目资产，查看历史图，或从历史消息开启独立会话继续设计。
- **流式交互**：助手正文与阶段状态通过 SSE 返回；中断后可恢复运行结果。

项目资料上传和检索能力仍在迭代中。检索策略及真实 Embedding 接入目前暂缓，具体状态见[待做清单](specs/待做清单.md)。

## 当前状态

项目处于持续开发阶段。工作台与正式 API 的 AC1–AC7 主流程已完成本机验收；Agent 的任务分流、多步执行和定向改图能力继续按模块完善。验收记录、未完成事项与后续优先级统一维护在[待做清单](specs/待做清单.md)，README 不重复维护详细开发状态。

## 架构概览

ArchFlow 采用 pnpm Monorepo 和模块化单体结构。Web 工作台调用 NestJS API；API 负责身份验证、持久化和运行管理；Agent 包负责模型交互、任务编排与架构图校验。前后端共享的请求、响应和运行事件契约由 `packages/shared` 管理。

| 路径              | 职责                                  | 主要技术                         |
| ----------------- | ------------------------------------- | -------------------------------- |
| `apps/web`        | 工作台、对话、画布与 API/SSE 消费     | Next.js、React、React Flow       |
| `apps/api`        | HTTP 接口、认证、业务协调与持久化调用 | NestJS、TypeORM                  |
| `packages/agent`  | 意图分流、任务执行、模型请求与图校验  | TypeScript、OpenAI Node SDK、Zod |
| `packages/db`     | 数据库实体与迁移                      | TypeORM、PostgreSQL              |
| `packages/shared` | 前后端共享 Schema 与常量              | Zod、TypeScript                  |

本地正式接口使用 PostgreSQL（含 pgvector）、Redis 和 MinIO，可通过 Docker Compose 启动。Agent 编排由项目自行实现，不依赖 LangChain、LangGraph 或 Vercel AI SDK。

## 快速开始

### 环境要求

- Node.js 20.12 或更高版本
- pnpm 9 或更高版本
- 使用正式 API 时需要 Docker

### 本地工作台

默认启动本地 Mock 工作台，无需数据库、Docker 或模型密钥：

```sh
pnpm install
pnpm dev:web
```

打开终端显示的本地地址，通常为 `http://localhost:3000`。

如需在本地工作台预览真实模型，在 `apps/web/.env.local` 中配置服务端模型变量：

```dotenv
ARCHFLOW_PREVIEW_AGENT=1
OPENAI_API_KEY=你的模型服务密钥
OPENAI_MODEL=支持 JSON 对象输出和流式对话的模型名
OPENAI_BASE_URL=
```

此预览使用本地 Mock 登录和数据，不等同于连接正式 API。不要将模型密钥提交到版本库。

### 正式 API 联调

将仓库根目录的 `.env.example` 复制为 `.env`，配置 `JWT_SECRET` 和所需的模型服务变量。随后在 `apps/web/.env.local` 设置 API 地址：

```dotenv
NEXT_PUBLIC_API_BASE_URL=http://localhost:3001/api/v1
```

启动基础设施、执行迁移并运行前后端：

```sh
docker compose up -d
pnpm db:migrate
pnpm dev
```

Web 默认运行于 `http://localhost:3000`，API 默认运行于 `http://localhost:3001`。接入文本检索时还需按当前 Embedding 配置要求设置对应变量；该能力的开发状态以待做清单为准。

### 常用检查

```sh
pnpm test
pnpm lint
pnpm typecheck
```

## 文档

| 文档                                             | 内容                                 |
| ------------------------------------------------ | ------------------------------------ |
| [待做清单](specs/待做清单.md)                    | 当前进度、验收证据、待办事项和优先级 |
| [架构规划](specs/架构规划.md)                    | 架构边界、已定决策与后续演进原则     |
| [数据流](specs/数据流.md)                        | 主要业务流程与服务间数据流转         |
| [MVP 验收边界](specs/mvp.md)                     | 产品范围与 AC1–AC7 验收记录          |
| [API 文档](specs/API文档)                        | 接口契约与资源说明                   |
| [Agent 架构讨论交接](specs/Agent架构讨论交接.md) | 本地体验、正式联调与历史上下文       |
| [工程决策记录](specs/DECISIONS.md)               | 实施中形成的工程决策                 |
