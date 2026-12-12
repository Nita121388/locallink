# 设计：测试马拉松执行体系

## 1. 测试资源与环境（实测 2026-12-12 晚）

| 资源 | 事实 | 用途 |
|---|---|---|
| 本机（Windows 开发机） | 仓库 E:\primary\projects\locallink；Node 22；git 干净于 ca6b1b5 | 主战场：mock 全链路、e2e、静态扫描、UI 冒烟 |
| 本地 mock | `node scripts/run-mock.mjs`（默认 8100 或环境变量） | 破坏性/边界测试唯一许可环境 |
| 100.110.167.25 | 家里 AnyDoor 生产服务端：8100 HTTPS 通（200）、SSH 22 开（密码认证，无 key）、无其它开放端口 | 只读真实环境验证：UI 真数据冒烟、CLI home profile、真实网络行为 |
| home profile | `~/.locallink/config.json`：https://door.break.ccwu.cc，7 台设备（cloudcone Linux 在线、my-work-cp Windows 在线、其余离线） | CLI/网页真实链路；**只读** |
| office profile | https://192.168.11.15:8100 当前不可达 | 不用 |

**生产红线**：对 100.110.167.25 / home profile 只做 GET / 只读操作、少量小文件发送到自己设备的收件箱也不做（除非用户已批）。压测、注入、删除一律 mock。

## 2. 执行拓扑（Snorkeling blocks）

```
[主会话 pi] ——创建/交接——> [Marathon 测试块 @snorkeling]  ← 干活的接手代理
        \——创建——> [监督块 @snorkeling]  ← 定时看护，不动代码
```

- **Marathon 测试块**：`nblk --task-file .trellis/tasks/12-13-full-test-marathon/BRIEF.md --tab new`，模型 deepseek/deepseek-v4.1-flash，cwd = 仓库根。
- **监督块**：每 15–20 分钟检查 Marathon 块状态（`wsh agent list` / block 输出尾部）；发现卡死/退出/长时间无输出 → 先 `wsh agent send --block <id>` 唤醒，仍无响应 → 用 BRIEF.md 重建新块（PROGRESS.md 保证无缝接手）。监督日志写 supervisor-log.md。监督块自己不改代码、不跑测试。

## 3. 测试分层与产物约定

| 层 | 落点 | 说明 |
|---|---|---|
| 自动化用例 | `tests/*.mjs`（入库，命名 `<域>-test.mjs / -check.mjs`，复用现有 e2e 风格） | 一次性探针不入库，放任务 `scripts/` |
| 发现记录 | `findings/F-<编号>-<slug>.md`：复现步骤/证据/严重级/状态(open→fixed/wontfix→决策) | 确定且低风险 → 直接修；带方案分歧 → decisions.md |
| 进度 | `PROGRESS.md`：追加式日志，顶部是「下一步」+ 接手须知 | 每次 agent 接手/换班必须写一条 |
| 决策队列 | `decisions.md`：D-<编号>、背景、选项、推荐、影响 | 只等用户评审，不自行实施 |
| 覆盖矩阵 | `coverage-matrix.md`：域 × 用例编号 × 状态 × 证据 | 报告的数据源 |
| 测试报告 | `audit/2026-12-12/REPORT.md` + answer 页 | 最终交付 |

## 4. 执行阶段（implement.md 详单）

1. **P0 准备**：读 PRINCIPLES.md（git 原则）、跑全量现有测试建立基线。
2. **P1 接口**：路由清单 → 正反向矩阵（重点：错误码契约、越权、离线、限流、guest 隔离）。
3. **P2 CLI**：子命令矩阵 + 反向参数 + 双 profile 路由 + 退出码。
4. **P3 UI 自动化**：桌面/移动视口冒烟 + 核心交互回归（含新功能：位置下拉、小程序视图、CA 安装引导）。
5. **P4 性能**：大目录扫描心跳、消息列表 10k、并发传输、SSE 广播风暴。
6. **P5 易用性/打磨**：文案诚实性走查、空态/错误态、窄屏、暗色。
7. **P6 代码质量/架构**：零构建/转义/信封/审计日志断言；server.js 60 行边界、双端一致性扫描。
8. **P7 报告**：覆盖度统计、分级发现、修复清单、decisions 摘要。

## 5. 修复规则

- 复现测试先行（红）→ 最小修复 → 全量相关测试（绿）→ 独立 commit（feat/fix scope 语义，中文 body 说为什么）。
- 涉及产品行为取舍的（文案口径、默认值、交互形态）→ decisions.md，不修。
- 每个修复 commit 后更新对应 findings 状态与 coverage-matrix。

## 6. 风险

| 风险 | 缓解 |
|---|---|
| deepseek-flash 模型在长任务上跑偏 | BRIEF.md 写死每日/每阶段核对 coverage-matrix；监督块唤醒时要求复述「下一步」 |
| 生产环境误伤 | §1 红线 + 只读断言清单（写死允许的接口白名单） |
| 测试互相抢端口/污染 | 每个 e2e 套件用独立端口（现有测试已如此），新套件沿用 |
| 上下文爆掉 | PROGRESS.md 接手协议；监督块负责重建 |
