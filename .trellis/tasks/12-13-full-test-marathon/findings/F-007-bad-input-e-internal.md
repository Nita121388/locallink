# F-007 坏输入返回 400 但错误码用 E_INTERNAL（exec 缺 script / 非法 guestId）

- 严重级：P2（错误码是契约：E_INTERNAL 语义是服务端故障，客户端分支会误判为「服务端 bug 可重试」）
- 状态：已修复
- 复现（修复前）：`POST /api/devices/:id/exec` body `{}` → 400 `{code:'E_INTERNAL', msg:'script 不能为空'}`；`POST /api/auth/guest` 带非法 guestId → 400 `{code:'E_INTERNAL', msg:'guestId 格式不合法'}`。
- 根因：`codedError('E_INTERNAL', ...)` 写死；这两处都是客户端坏输入，正确语义是 E_BAD_REQ（全仓其余坏参数检查都是 E_BAD_REQ）。
- 修复：auth.js:596、server.js:2569 两处 E_INTERNAL → E_BAD_REQ；tests/api-matrix-test.mjs §D/§F 断言固化（红→绿）。
- 回归：api-matrix 61 项全绿；无任何调用方对这两条消息依赖 E_INTERNAL（grep 确认）。
