# F-008 /files 与 /file-roots 对不存在设备返回 503 E_OFFLINE（应为 404 E_NOFILE）

- 严重级：P3（错误码契约一致性）
- 状态：已修复
- 复现（修复前）：GET /api/devices/:未知ID/files → 503 E_OFFLINE「设备当前离线」。同语义的 text/upload/label/messages/label-history 都先查 `config.devices` 返回 404 E_NOFILE。
- 根因：这两个 handler 缺设备存在性检查，直接落到 hub.sendRpc → connections 里没有 → E_OFFLINE。前端/CLI 无法区分「设备不存在」与「暂时离线」，重试引导文案会误导。
- 修复：补上与 text handler 相同的存在性检查（404 E_NOFILE）；api-matrix-test §E 固化断言。
- 回归：api-matrix 61 项全绿；e2e-test / personal-e2e-test（真实路径浏览链路）复跑绿。
