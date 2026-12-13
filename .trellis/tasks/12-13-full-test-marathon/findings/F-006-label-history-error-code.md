# F-006 label-history 的「设备不存在」错误码 E_NODEVICE 与全仓 E_NOFILE 不一致

- 严重级：P3（错误码契约一致性）
- 状态：已修复（修复前提：全仓 grep 确认无任何调用方依赖 E_NODEVICE）
- 证据：`server.js:2960` GET /api/devices/:id/label-history 对未知设备返回 `E_NODEVICE`；同语义的其余 9 处（upload/download/files/exec/label/presence/avatar/messages/merge-into）全部返回 `E_NOFILE`。
- 违反：PRINCIPLES §1「错误码是契约，code 稳定」——同一语义两个码会让依赖 code 分支的 CLI/前端二义。
- 修复：E_NODEVICE → E_NOFILE，并加进 tests/api-matrix-test.mjs 的错误码契约断言（同一语义同码）。
