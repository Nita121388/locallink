# 待用户抉择（明早拍板）

> 审计过程中发现的「不确定是设计如此还是问题」的条目。已按默认理解继续测试，不阻塞。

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
