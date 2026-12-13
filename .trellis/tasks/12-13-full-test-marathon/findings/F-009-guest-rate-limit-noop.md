# F-009 匿名 guest 入口的限流空转（只查不记，永远等不到 429）

- 严重级：P3（安全/资源：限流形同虚设，坏输入可无限重试）
- 状态：已修复
- 复现（修复前）：连打 30 次 `/api/auth/guest`（坏 guestId 或任意）也不会出现 429；同一 IP 的 master-login 5 次错误就会锁（personal-e2e 已覆盖）。
- 根因：server.js guest 路由调用了 `guardAuthRate(req,res,'guest')`（只做 checkRateLimit），但 catch 分支没有 `recordLoginFailure`——与 master-login/device-login 的写法不一致，计数永远是 0。
- 修复：catch 分支补 `auth.recordLoginFailure(ip, 'guest')`；bad 输入 5 次后锁 5 分钟，锁定期间合法 guestId 也被 429（不可绕过）。
- 回归：api-matrix-test §G 两条断言（触发 429 + 锁定不可绕过）红→绿。
