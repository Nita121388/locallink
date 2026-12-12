# Git 核心原则（测试的判定基准）

> 来源：git log --oneline -60 + audit/2026-12-10 全套审计。测试中「这算不算 bug」先对照本表。

## 提交纪律

- Conventional Commits + scope：`feat(scope)` / `fix(scope)` / `polish(scope)` / `docs(scope)` / `chore(task)` / `audit`。
- **polish 是一等公民**：界面文案、徽标、触控目标尺寸这类「不是坏但不好」的改动单独成 commit——测试的「界面打磨」域按此标准报问题。
- 一个任务一条 feat 主线 + `chore(task): archive ...` 收尾；任务目录未归档前不跟踪（untracked 是惯例）。
- commit body 中文说明**为什么**（动机、真机实测教训），不只说做了什么。

## 功能变动核心原则（从历史提炼，测试按此断言）

1. **错误码是契约**：`{ok:false,code,msg}`，code 稳定（E_DENY/E_OFFLINE/E_NOFILE/E_LIMIT/E_NO_GRANT/E_EXPIRED/E_REVOKED…），msg 可改。前端/CLI 依赖 code 分支 → 接口测试必须断言 code。
2. **文案诚实**：暂存就说暂存、失败就说原因（polish(errors) 系列先例）；空态不吓人（「离线设备不再硬拉 503」「访客直接渲染说明而不发请求」）→ UI 测试反向用例的黄金标准。
3. **权限最小化 / 审批留给人**：CLI/AI 凭证不含 admin；非管理员看不到管理入口；访客只能发送不能读盘；每个新路由显式 auth scope。
4. **设备身份自报**（`/identity` 是唯一事实源）；浏览器同 IP 认领只认「此刻在线」。
5. **离线降级而非报错**：缓存快照可看、操作引导重连，而不是弹错。
6. **双端一致**：agent-node 与 C# 同语义，e2e（C#）+ personal-e2e（agent-node）双断言（12-12-device-path-browse 教训）。
7. **安全红线**：PathGuard 白名单（UNC/ADS/保留名/reparse 拦截）、guest 隔离目录、审计全量留痕（谁/何时/参数/结果）。
8. **性能红线**：逐级懒加载、limit 封顶、异步不卡心跳、不做全盘递归（12-13 browse 实现）。
9. **真机实测收尾**：功能改动最后一步是真机验证，失败即交接包（CA 安装先例）。
10. **测试可移植**：跨平台守卫（macOS/Windows 双跑）、不硬编码环境名（曾有缺陷：硬编码环境名被修）。
11. **零构建是产品约束**：web 无依赖无 CDN；agent-node 零依赖；C# 零 NuGet。
12. **回放可恢复**：JSONL 追加写、重启尾部重建内存。

## 审计先例（audit/2026-12-10 可复用资产）

- 已有套件：API 79 + CLI 39 + UI 22 + 真环境探针 17 + 边界 10；EPIPE 死循环、CLI 退出码、硬编码环境名等缺陷修复先例。
- 遗留：browser-check「批量文件发送完成」偶发超时（12-13 检查时仍复现于 HEAD 基线，非新回归）→ 本马拉松应修掉。
