# AnyDoor 自动化测试与产品打磨 · 2026-12-10

> **接手 30 秒**：读 `PROGRESS.md`（实时状态）→ `03-findings/FINDINGS.md`（问题清单）→ `03-findings/DECISIONS.md`（待用户拍板）。

## 本次任务（用户指令原文要点）

1. 新建测试专用文件夹（本目录）
2. 用例设计全面完整：功能/界面/布局/按钮/CLI/接口，正向 + 反向
3. 梳理历史修改，提炼用户对功能的设计要求（性能好、傻瓜式）
4. 发现问题 → 确认后修改；不确定是设计还是问题的 → 记录待用户抉择
5. 分支 `audit/2026-12-10`，过程实时记录进度
6. 测试环境：本机（LAN 模式真部署 + 隔离 mock）、云端 `door.break.ccwu.cc`（personal 模式）、
   `100.110.167.25`（chemclin，Tailscale，当前离线 → 见 03-findings/ENVIRONMENTS.md）
7. 最终生成 HTML 报告到 `~/Primary/Apps/answer-me-with-html`

## 目录结构（一处一事，不交叉）

```
audit/2026-12-10/
├── README.md                 ← 本文件：任务与导航
├── PROGRESS.md               ← 实时进度台账（接手先读）
├── pending-ci-workflow.patch  ← 无法推送的 CI 改动（OAuth token 无 workflow scope，待用户推）
├── 00-requirements.md        ← 从 git 历史提炼的用户设计要求（不变基线）
├── 01-cases/                 ← 用例设计（纯设计，不含执行结果）
│   ├── INDEX.md              ← 用例总表（ID / 模块 / 正反向 / 状态）
│   ├── api.md                ← 服务端接口用例
│   ├── ui.md                 ← 界面/布局/按钮用例
│   ├── cli.md                ← CLI(ll.mjs) 用例
│   └── boundary.md           ← 边界条件与逻辑漏洞专项
├── 02-runs/                  ← 按环境分目录的执行记录与原始产物
│   ├── local/                ← 本机（127.0.0.1:8100 真部署 + 隔离 mock）
│   ├── cloud/                ← door.break.ccwu.cc（personal 模式，只读/无害操作）
│   └── chemclin/             ← 100.110.167.25（离线，阻塞记录）
├── 03-findings/
│   ├── ENVIRONMENTS.md       ← 三个环境的连通性快照
│   ├── FINDINGS.md           ← 确认的问题（含修复状态）
│   ├── DECISIONS.md          ← 不确定是设计还是问题 → 待用户明天抉择
│   └── FIXES.md              ← 已修内容与验证证据
├── 04-report/
│   └── index.html            ← 最终 HTML 报告（另同步到 ~/Primary/Apps/answer-me-with-html）
└── assets/                   ← 截图等大文件
```

## 数据红线（继承 docs/polish/HANDOFF.md）

- 绝不修改/删除：`~/.locallink`、`server/config.json`（真实配置）、`tmp/` 既有数据、`*.key`/`certs/`
- 对真部署环境（127.0.0.1:8100 / door.break.ccwu.cc）只做**只读探测 + 无害负向用例**（401/404/400 类）；
  一切会改数据的用例一律在隔离 mock 环境（`tmp/audit-*`）执行
- 删除用 `trash`；实验数据只放 `tmp/audit-*`（已 gitignore）
