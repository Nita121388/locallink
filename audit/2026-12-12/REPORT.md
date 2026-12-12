---
collapse: true
---

# AnyDoor/LocalLink 全项目自动化测试马拉松报告

- 时间：2026-12-13 00:40 – 02:1x · 执行：测试马拉松 agent（deepseek-v4.1-flash）
- 基线：ca6b1b5（audit/2026-12-10）· 分支 audit/2026-12-10
- 任务档案：`.trellis/tasks/12-13-full-test-marathon/`（PROGRESS / coverage-matrix / findings / decisions）
- 判定基准：`PRINCIPLES.md`（git 历史提炼 12 条原则）

## 一句话结论

基线 27 套件 3 个失败全部根因化并修复（含一个被误记「偶发」的确定性失败）；新增 3 个矩阵套件（API 63 / CLI 22 / 性能 14）全绿；共 9 项发现（7 项已修、1 项架构债进决策、1 项文档漂移留用户），产品功能层面无新增回归。

## 覆盖度

| 域 | 结果 | 证据 |
|---|---|---|
| 基线回归 | 27/27 套件绿（起步 24/27） | tmp/baseline-2026-12-13/summary.md；全部有计数断言的套件明细见 coverage-matrix |
| 接口 API（99 条路由注册全盘点） | ✅ 正向由既有套件覆盖，反向 63 项全绿 | tests/api-matrix-test.mjs（未认证/凭证状态/scope/访客越权/离线·不存在/坏参数/限流/信封） |
| CLI（25 个一级命令盘点） | ✅ 正向既有覆盖，反向 22 项全绿 | tests/cli-matrix-test.mjs（E_USAGE/E_DENY=exit 3/不可达/过期降级） |
| UI 自动化 | ✅ browser-check 106 项（含 390px 移动端由 ca-trust/personal-browser 覆盖） | browser-check / grouping-ui / grants-ui / ca-trust-ui / guest-entry / visibility |
| 性能 | ✅ 4/4 阈值达标，余量大 | tests/perf-test.mjs（roots 12ms<200；扫描期间并发 RPC 39ms 心跳不断；5 路并发 sha256 无损；100 事件风暴 100/100 送达） |
| 代码质量 | ✅ 转义 64 处复核无可利用注入；信封 228/228 ok 首键；零构建无外部域；审计留痕在拒绝路径全覆盖 | scripts/scan-*.mjs |
| 架构整洁 | ⚠ 12 个 handler >60 行（违反 backend spec）→ D-001 | F-004 |
| 易用性 | ✅ 静态走查 + 既有 UI 断言（文案诚实/空态/触控高度）；键盘可达性仅静态确认 | coverage-matrix §5 |

## 发现与修复（findings/，P0=0 P1=0 P2=4 P3=5）

### 已修复（7 项，独立 commit）

| # | 发现 | 级别 | 修复 commit |
|---|---|---|---|
| F-003 | browser-check「批量发送」稳定超时：**机器快必失败**（文件组折叠不渲染子卡），机器慢才偶然通过——审计遗留的「偶发」其实是确定性失败，测试断言落后于 12-10 聚合设计 | P2 | 390579e |
| F-007 | 坏输入 400 却带 E_INTERNAL（exec 缺 script、非法 guestId）——错误码语义污染 | P2 | 3281d8c |
| F-001 | grouping-test Windows ESM 绝对路径导入即崩（可移植性红线） | P2 | c4916f5 |
| F-002 | grouping-ui-check Chrome 候选缺 Windows 路径（可移植性红线） | P2 | db7bab7 |
| F-009 | guest 匿名入口限流空转：只查不记，永远等不到 429 | P3 | 3281d8c |
| F-008 | /files、/file-roots 未知设备 503 E_OFFLINE（应为 404 E_NOFILE，与 9 处同语义路由不一致） | P3 | 3281d8c |
| F-006 | label-history「设备不存在」用独有 E_NODEVICE（其余同语义全 E_NOFILE） | P3 | 3281d8c |

### 未修（留用户）

- **F-004（P3·架构债）**：server.js 12 个 handler >60 行（最大 188 行 provision/upload），违反 `.trellis/spec/backend/directory-structure.md`；web/app.js 5339 行同类。→ **D-001 建议 C：单独开重构任务**（热路径回归面大，马拉松内不顺手改）。
- **F-005（P3·文档漂移）**：PRINCIPLES「agent-node 零依赖」与实际（ws 自始是运行时依赖）不符；建议改表述为「除 ws 外零依赖（零构建）」，不改代码。

## 测试新增（可长期跑）

- `tests/api-matrix-test.mjs` — 接口反向矩阵 63 项（纯本地、无 agent、确定性）
- `tests/cli-matrix-test.mjs` — CLI 反向矩阵 22 项（退出码契约：E_DENY=3、E_USAGE=1）
- `tests/perf-test.mjs` — 性能阈值 14 项（agent-node + 6000 文件 + 5 路并发 + SSE 风暴）

## 风险与遗留

1. **agent 默认 maxConcurrentTransfers=3**：第 4 路并发传输立即 413 E_LIMIT「超出单设备最大并发传输数」——设计内限流，CLI/网页串行发送不受影响，多端同时批量传文件会遇到，文案诚实但值得知晓。
2. exec/apps 的接单闸门是 **403 E_UNAVAILABLE**（铁律 3，实时 presence），与文件类 503 E_OFFLINE 语义不同：文档/前端分支时注意区分（本报告已按设计断言）。
3. 键盘可达性（Tab 顺序、焦点圈）只有静态确认，无自动化用例。
4. CA/部署坏 token 的 4xx 契约未覆盖（低优先）。
5. 生产只读环境（100.110.167.25）本次未触发使用（本地 mock 足够覆盖），零风险。

## 修复性提交清单（共 6 个，全部本地未推送）

```
c4916f5 fix(tests): grouping-test 在 Windows 上可跑——ESM 绝对路径转 file:// URL
db7bab7 fix(tests): grouping-ui-check 补 Windows Chrome 候选路径
390579e fix(tests): browser-check 批量发送断言跟进 12-10 文件组折叠设计
3281d8c fix(api): 错误码契约一致性 + 匿名入口限流补记失败，附接口反向矩阵测试
e1b5215 feat(tests): CLI 反向矩阵——退出码契约/不可达/越权/凭证降级 22 项
bdd7f87 feat(tests): 性能阈值验收 14 项——扫描心跳/5 路并发/SSE 风暴/roots 冷启
```
