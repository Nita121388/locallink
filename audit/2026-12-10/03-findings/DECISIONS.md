# 待用户抉择（已拍板）

> 审计过程中发现的「不确定是设计如此还是问题」的条目。
>
> **2026-12-10 用户已按建议方案拍板并全部落地**（见文末「拍板结果」）；下表保留原始决策依据。

| # | 事项 | 现状 | 我的理解/建议 | 证据 |
|---|---|---|---|---|
| D-01 | `grant request --json` 不等待时 **exit=2** | `ll.mjs` 用非零退出码表达「已申请待批」，`token request` 同款 | 语义有点反直觉（脚本 `&&` 链会断）。建议：JSON 模式下待批也算成功（exit 0），用 `status` 字段区分 | `cmdGrantRequest` return 2 / `cmdTokenRequest` |
| D-02 | presence `mode` 非法值静默降级 | `{mode:"always"}` → 200，实际切到 receive-only，无任何提示 | fail-closed 方向正确；但调用方（CLI 自己会校验枚举）拿不到反馈。建议 400 | server.js presence 路由 |
| D-03 | `label` 上限 40 字 / guest 名字 24 字，**错误码都是 E_INTERNAL** | 文案 OK | 见 F-04，错误码语义统一是否要做 | A-46 |
| D-04 | token/grant 申请理由、guest 名字的长度上限 | 理由 5000 字实测**没有**限长（409 因重复申请被拒） | 审批台账里超长理由占版面；建议限 200（与前端 maxlength=200 对齐——前端已限、API 未限，口径不一致本身就是问题） | A-108 / gr-reason maxlength=200 |
| D-05 | personal 模式 `pair/status` 用错 pollSecret 返回 401 | 与「错口令」同码，无法区分「凭证错」与「已过期」 | 401 会与锁定机制混淆？实测无误锁。可保持 | A-28 |
| D-06 | 设备删除 `DELETE /api/devices/:id`（owner bearer）通过 | LAN owner token（admin scope bearer）可删任意设备 | 与「审批类操作留给人」不冲突（这是 admin 运维能力）；确认是否要二次确认/审计告警 | A-58 |
| D-07 | master-login 锁定期内**正确口令也 401** | 同 IP 连错 5 次后锁 15 分钟，锁定期内即使口令对也拒绝且文案是「主口令不正确」 | 建议锁定期返回 429/423 并说明「已锁定，X 分钟后再试」，避免用户怀疑口令记错反复试 | A-17 |
| D-08 | `ll devices` 空列表 + 全部环境 OK 时 exit 0 | 0 台设备是正常状态 | 保持（已是合理行为） | — |
| D-09 | **LAN 模式下 Web 看不到任何审批入口** | `isApprover()` 在非 personal 直接 false：设置菜单「授权管理」、移动端「🔔审批」键都隐藏；而 grant/token 审批 API 在 LAN 完全可用（CLI 刚验证过 grant request→approve 闭环）。仓库自带 `tests/grants-ui-check.mjs` 因此红（它期望 LAN 管理员可见授权管理）且不在 CI 里 | 两种选择：① 设计如此：LAN 审批只走 CLI（需修 grants-ui-check 用例）；② 遗漏：LAN 管理员也应看到审批入口（把 isApprover 的 personal 门去掉）。**我倾向 ②**：注释里写「SSH 认证（公司内网运维身份）」也算管理员，说明本意含 LAN | `web/v2.js:139` + `02-runs/local/ui.md` U-04 ⚠️ + `grants-ui-check` 1 失败 |
| D-10 | `grant request`/`token request` 的 `--json` 输出 `code6` 字段 | c57245a 说「审批去掉确认码」但 CLI JSON 仍回 code6（服务端保留字段兼容）| 保持现状（API 兼容），仅确认 | cmdGrantRequest |
| D-11 | **删除设备是否级联清理消息历史/暂存？** | `DELETE /api/devices/:id` 清了授权（purgeForDevice）但不清消息：① `/messages` 对已删设备仍返回 200（API 语义不一致）；② 这些消息在 UI 里永远不可达，成为孤儿数据越积越多。messageStore 已有现成 `clearDevice()` | **我建议级联清理**（与授权同语义，「删干净不留幽灵」），但删除是不可逆动作，留给你拍板：A=级联清理（推荐）；B=保留（则 messages 路由应 404 + storage cleanup 加孤儿回收） | boundary.md B-21 ⚠️ + server.js:2370 |
| D-12 | 服务端是否提前拒绝含 `\` 的 destPath | 反斜杠路径在 POSIX agent 上落成普通文件名（不越界），Windows agent 的 PathGuard 会拒绝穿越；绝对路径与 `../` 已被拦 | 防御纵深：服务端 upload 时对 `X-Filename`/`X-Dest-Path` 同时拒绝 `/` 与 `\`，给出更干净的错误（现在错误来自 agent 端，文案没问题） | boundary.md B-04 ⚠️ |

## 拍板结果（2026-12-10，用户：「按照建议方案做」）

| # | 拍板 | 落地改动 | 验证 |
|---|---|---|---|
| D-01 | 采纳：JSON 模式待批 exit 0 | `ll.mjs` cmdGrantRequest/cmdTokenRequest 的 `--json` 不等待分支 return 0（status:'pending' 区分）；人读模式维持 exit 2 信号 | grants-cli C1/C3、token-cli K1 改为断言 exit 0，全绿 |
| D-02 | 采纳：非法 mode 400 | presence 路由枚举校验，400 `E_BAD_REQ`（原静默降级 receive-only） | 冒烟：`mode:"always"` → 400 |
| D-03 | 采纳 F-04 方向：输入校验码统一 | label 空/超长、guest 名字超长、emoji 非法、text 非字符串、master-login 空口令 → `E_BAD_REQ`（400）。`E_NOFILE→E_NODEVICE` 更名涉及 CLI/前端多处判断，留待后续专项 | api.mjs A-08/A-46/A-48 仍过（400） |
| D-04 | 采纳：理由限长 200（拒绝而非截断） | grants.js / tokenRequests.js：>200 字直接 400 `E_BAD_REQ`，不再 `slice(0,200)` 静默截断 | 冒烟：201/5000 字均 400 |
| D-05 | 保持现状 | 无改动（401 不与锁定机制混淆，实测无误锁） | — |
| D-06 | 保持现状 | 无改动（admin 运维能力，audit 已记录 device.removed） | — |
| D-07 | 采纳：锁定态说清是锁定 | guardAuthRate 锁定文案改为「尝试次数过多，已临时锁定，请 X 分钟后再试」+ `retryAfterSec` 字段；仍 429 | 冒烟：锁定期内正确口令 429 且文案含「锁定」 |
| D-08 | 保持现状 | 无改动（0 台设备 exit 0 合理） | — |
| D-09 | 采纳方案②：LAN 管理员可见审批入口 | `web/v2.js` isApprover() 去掉 `!isPersonal()` 门（SSH 认证管理员=公司内网运维，审批 API 在 LAN 本就可用；pair 类待办 LAN 下自然为空） | grants-ui-check「管理员在设置菜单看到授权管理」转绿 |
| D-10 | 保持现状 | 无改动（code6 字段向后兼容，grant/token 审批仍在用） | — |
| D-11 | 采纳方案 A：级联清理 | `DELETE /api/devices/:id`：`messageStore.clearDevice` + `transfers.purgeDeviceStaging`，audit/响应带 `purgedMessages`/`purgedStagingFiles`；`GET messages` 对已删设备补 404 | 冒烟：删后 404、messages.jsonl 无残留 |
| D-12 | 采纳（略作收敛）：服务端前置拒绝穿越 | upload 对 X-Filename/X-Dest-Path 前置拒绝：UNC、盘符、绝对路径、`.`/`..` 段（两种分隔符都拦）→ 400 `E_BAD_REQ`。注：未照字面「拒绝一切含 / 或 \ 的值」——子目录是合法用法（Web 端 joinRemote 支持），拦的是穿越/绝对语义 | 冒烟：`..\..\`、`/etc/passwd`、`C:\`、`sub/../../` 均 400；合法 `sub/dir/a.bin` 放行 |

配套回归：`run/decisions-smoke.mjs` 21/21；仓库测试套件结果见 FIXES.md 回归矩阵（本次更新）。
