# ADR 0001：pnpm monorepo 与 React + Workers 技术栈

- 状态：已接受
- 日期：2026-11-23

## 背景

拾光是一个单人 MVP，需要在有限时间内同时交付产品界面、边缘 API、持久化、Agent 运行与可观测能力。前后端共享大量数据结构（Outbox 卡片、任务状态、WS 帧），且希望部署保持简单：一个域名、一个 Worker、一份静态资源。

## 决策

- 使用 **pnpm workspaces** 单仓库：
  - `packages/shared` 存放 Zod 契约与跨端工具；
  - `apps/api` 为 Cloudflare Worker；
  - `apps/web` 为 React PWA。
- 共享包直接从 `src` 导出 TypeScript 源文件，由两端各自编译，不引入额外的构建产物与发布流程。
- 前端使用 **React 19 + Vite 8 + Tailwind CSS 4**，服务端状态使用 TanStack Query。
- 边缘服务使用 **Hono 4 + Cloudflare Workers**，静态资源与 API 同域部署。
- 数据类型使用 **Zod 4**，请求、响应、WS 帧与 Outbox 卡片都以 schema 为唯一事实源。
- TypeScript 固定在 **~6.0.3**：当前 `typescript-eslint` 8.x 的 peer 范围尚未覆盖 7.x；升级前先确认 lint 工具链。

## 结果

**收益**

- 契约改动在一个 PR 内完成，前端与 API 不会漂移。
- 单次 `pnpm deploy` 同时发布静态资源与 Worker，无跨域与 Cookie 问题。
- Vite 开发代理让本地保持与生产一致的 `/api`、`/ws` 路径。

**代价**

- Workers 运行时限制（无 Node 原生模块、CPU 时间、DO 单实例）成为架构约束。
- 共享包从源码导出，要求两端 tsconfig 与打包器都能处理 workspace TS 依赖；CI 必须跑完整类型检查。
- TypeScript 暂时落后于最新大版本。

## 备选方案

- **Next.js 全栈**：开发体验好，但部署到 Workers 的适配成本与冷启动不符合“常驻轻边缘”的目标。
- **前后端分仓**：契约同步成本高，不符合单人维护。
- **tRPC**：类型体验好，但 Worker/DO 的 RPC 边界与 REST 调试、缓存、鉴权中间件更需要显式契约；Zod + fetch 更直接。
