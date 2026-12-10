# Frontend Development Guidelines

> `web/`：零构建原生 ES Modules 前端。无框架、无依赖、无打包——浏览器直接加载。

---

## Overview

| 层 | 文件 | 职责 |
|---|---|---|
| 状态 | `store.js` | 单例 state + on/emit + 领域方法 |
| 主应用 | `app.js` | 会话、渲染循环（`renderMessage` 唯一入口）、overlay 管理 |
| 扩展层 | `v2.js` | 个人公网模式交互（门禁/审批条/扫码/环境胶囊/移动端） |
| 组件 | `components/*.js` | 纯函数返回 DOM，回调注入 |
| 样式 | `style.css` | `:root` Design Tokens + 组件类 |
| 入口 | `index.html` | 静态骨架 + hidden/class 显隐 |

产品视觉体系：暖白极简（Notion 风）三栏工作台；移动端 <=768px 底部 4 Tab + PWA。

---

## Guidelines Index

| Guide | Description | Status |
|-------|-------------|--------|
| [Directory Structure](./directory-structure.md) | 文件职责与边界、index.html/style.css 约定 | ✅ Filled |
| [Component Guidelines](./component-guidelines.md) | el() 组件模式、回调注入、COPY 文案表、转义红线 | ✅ Filled |
| [Hook Guidelines](./hook-guidelines.md) | 订阅/SSE/定时器生命周期、F-16 竞态教训 | ✅ Filled |
| [State Management](./state-management.md) | store.js 单例、事件目录、localStorage 约定 | ✅ Filled |
| [Type Safety](./type-safety.md) | 运行时防御、可选链、常见坑表 | ✅ Filled |
| [Quality Guidelines](./quality-guidelines.md) | 门禁、自查清单、性能基线、禁止项 | ✅ Filled |

---

## 写前端代码前先记住

1. **零依赖是产品约束**（内网可用性）：不引框架、不上 CDN、不加包。
2. **转义是红线**：用户内容一律 `text` 属性或 `escapeHtml`。
3. **状态只从 store 领域方法走**，变更必 emit；组件保持纯函数。
4. **文案要诚实**：暂存就说暂存，失败就说原因；新文案进 `COPY` 表。
5. **SSE 为主、轮询兜底**，竞态要去重（`installGuide.js` 是参考实现）。
6. **移动端不是二等公民**：新 UI 必查 <=768px 表现与 44px 触控目标。
