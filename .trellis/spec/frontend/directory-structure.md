# Frontend Directory Structure

> `web/`：零构建原生 ES Modules 前端，无框架、无打包器、无 npm 依赖。

---

## Overview

- 浏览器直接加载 `index.html` + `<script type="module">`，改完刷新即生效，**没有 build 步骤**。
- 三个入口文件按模式分工：`app.js`（主应用）、`v2.js`（个人公网模式扩展层）、`store.js`（共享状态）。
- 组件 = 返回 DOM 节点的纯函数，放在 `components/`。
- 新增第三方库需要极强的理由——到目前为止一个都没有（二维码是自带的 `qrcode.js`）。

---

## Directory Layout

```
web/
├── index.html          # 单页入口，所有视图静态骨架都在这里（overlay 用 class 切换显示）
├── style.css           # 全部样式：CSS 变量 Design Tokens（:root）+ 组件类（BEM-ish）
├── app.js              # 主应用：boot → 会话建立 → 渲染循环 → 所有业务交互（≈5000 行，注意边界）
├── v2.js               # 仅个人公网模式挂载的扩展交互层（门禁页/审批条/扫码接入/环境胶囊/移动端 PWA）
├── store.js            # 零依赖状态中心：state + on/emit + 领域方法（见 state-management.md）
├── qrcode.js           # 自带二维码编码器（SVG 输出，无依赖）
├── manifest.webmanifest + icon.svg   # PWA
└── components/
    ├── ui.js           # 原子：el() / escapeHtml / toast / pill / collapsible / COPY 文案表
    ├── execCard.js     # 命令执行卡片（rerun/delete/isExecMessage）
    ├── fileCard.js     # 文件卡片 + 传输行（缩略图、保存、重试）
    ├── dropZone.js     # 拖拽 + 粘贴上传绑定
    ├── installGuide.js # 侧栏安装引导（凭证申请→批准→安装命令）
    └── versionBadge.js # 版本徽标
```

---

## 文件职责与边界

| 文件 | 职责 | 不要放 |
|---|---|---|
| `app.js` | 渲染函数（`renderMessage` 等）、API 调用、事件绑定、overlay 管理 | 新的可复用组件 |
| `v2.js` | 个人模式的额外 UI；通过 `initV2({api, ...})` 依赖注入接入 app | LAN 模式才有的逻辑 |
| `store.js` | 状态与状态变更方法，不碰 DOM | 任何 `document.*` |
| `components/*.js` | 可复用 DOM 构造函数，接收 `{options}` 回调 | 直接 fetch / 订阅全局 |

### app.js 已经很大，扩容前先想：

1. 新组件能否进 `components/`？
2. 新业务状态能否进 `store.js`？
3. 新交互层是否只在某模式需要（→ `v2.js` 模式）？

`renderMessage(msg)` 是消息渲染唯一入口：`exec` → `execCard`，`file` → `fileCard`，其余文本气泡。新消息 kind 从这里接入。

---

## index.html 约定

- 静态骨架 + `hidden`/class 控制显隐（`openOverlay(id)` / `closeOverlay(id)` 统一管理）。
- 新 overlay：HTML 骨架写在 index.html，行为写在 JS，不要 JS 里堆大段 HTML 字符串。
- 移动端（<=768px）断点在 style.css，新 UI 必须检查移动端表现（底部 4 Tab、44px 触控目标）。

---

## 样式约定（style.css）

- 颜色/间距/字号一律用 `:root` CSS 变量（`--brand`、`--bg-surface`、`--tag-blue-bg`…），禁止散落硬编码色值。
- 组件类名小写连字符（`tl-row`、`bubble-wrap`、`btn-primary`）；同义词双暴露是历史包袱（`.btn-primary` 与 `.btn.primary`），新代码用 `.btn-primary` 形态。
- 对比度至少 AA（4.5:1）——历史上 R9 修过一次不达标灰。
- 触控目标 >= 44px（F-08 拍板项）。
- 新增整块 UI 时写注释标明所属区块。
