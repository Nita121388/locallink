# PRD：CLI 列出本机加入的设备网（`networks` 子命令）

## 背景

本机 Agent 在 `127.0.0.1:8137-8146` 的 `/identity` 自报 `profiles: [{profile, baseUrl, deviceId, webLoginKey, ...}]`，
网页「设备网」下拉框靠它判断「这台机器加入过哪些网」。CLI（`skills/locallink/scripts/ll.mjs` v2.2.0）
内部已有 `probeLocalIdentity()` 读这些数据（用于免 Token 换会话），但没有任何子命令把它展示出来。

现状缺口（2026-12-11 实测）：

- `ll.mjs doctor --json` 的 `profiles[]` 来自 **CLI 自己的配置** `~/.locallink/config.json`，
  不是 Agent 自报——本机 CLI 配置只有 `default` 一个网，漏掉了 Agent 已加入的 `door.break.ccwu.cc`。
- `ll.mjs local info` 需要逐实例 `--device`/`--port` 查，且单次输出只含一个 profile。
- 直接 `curl 127.0.0.1:8137/identity` 可看但不是 CLI 能力。

## 需求

新增 `ll.mjs networks` 子命令：一条命令直出「本机加入过哪些设备网」。

### 功能

1. 扫描 `IDENTITY_PORTS`（8137-8146，尊重 `LOCALLINK_IDENTITY_PORTS` 环境变量，复用 `probeLocalIdentity()`）。
2. 汇总所有实例 `/identity` 返回的 `profiles` 数组（同一网多实例时按 `baseUrl` 去重）。
3. 人读输出：每行一个网——profile 名、baseUrl、设备名/hostname、实例端口。
4. `--json` 输出：`{ ok, networks: [{profile, baseUrl, deviceId, label, identityPort, agentVer?}], raw? }` 结构稳定可机读。
5. 无 Agent 在跑：友好提示（同 `local info` 的 E_NO_AGENT 语气），`--json` 时 `ok:false`，退出码非 0。

### 非目标

- 不做写入/切换网操作（只读命令）。
- 不调服务端接口（纯本机 127.0.0.1，离线可用，不触发限流）。

## 验收标准

1. `ll.mjs networks`：本机（双实例、两网）输出 2 个网，含 profile 名与 baseUrl。
2. `ll.mjs networks --json`：JSON 可被 `JSON.parse`，`ok:true`，`networks` 数组含两个网。
3. 无 Agent 环境（如 `LOCALLINK_IDENTITY_PORTS=19999`）：非 JSON 模式给友好提示，JSON 模式 `ok:false`，退出码 1。
4. `ll.mjs --help` 中列出该命令，README 命令示例区补充一行。
5. 现有 `tests/cli-e2e-test.mjs`（若覆盖 CLI 子命令）跑通不回归；如适用为 networks 增加最小断言。

## 参考

- 实现落点：`skills/locallink/scripts/ll.mjs`——`probeLocalIdentity()`（L399）、命令分发 switch（L3440 附近）、HELP 文本（L937 附近）、`cmdLocal`（参考其 E_NO_AGENT 处理）。
- README「设备网入口：只认『这台机器真加入过』」章节描述了 `/identity` 的 profiles 语义。
