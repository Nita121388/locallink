# 真实部署环境探针结果（只读 + 负向）

> 执行时间：2026-12-09T16:33:29.912Z · 通过 17 / 失败 0 / 共 17
> 环境：local=https://127.0.0.1:8100（LAN 真部署） · cloud=https://door.break.ccwu.cc（personal 真部署）

| 环境 | ID | 类型 | 用例 | 结果 | 备注 |
|---|---|---|---|---|---|
| local | A-01 | 正 | health | ✅ |  |
| local | A-02 | 正 | server/info 脱敏（LAN） | ✅ | branch=polish/product-audit ver=0.1.0 |
| local | A-38 | 反 | 未认证 devices 列表 401 | ✅ |  |
| local | A-15 | 反 | 匿名 me | ✅ | me=401 authenticated=false |
| local | A-10 | 反 | 伪造 token 401（不泄露设备存在性） | ✅ |  |
| local | A-111 | 反 | 不存在的 setupToken | ✅ | status=410 |
| local | E-11 | 正 | 静态资源 no-cache（改版不被缓存坑） | ✅ | cache-control=public, max-age=0 |
| local | A-115 | 正 | SSE 匿名订阅行为 | ✅ | 匿名 SSE status=401（401=fail-closed，可接受） |
| cloud | A-03 | 正 | server/info（personal） | ✅ |  |
| cloud | A-06 | 反 | 匿名 guest 403（红线） | ✅ | 访客发送已关闭 |
| cloud | A-38 | 反 | 未认证 devices 401 | ✅ |  |
| cloud | A-17a | 反 | master-login 错口令 ×1（不锁 IP） | ✅ | （只测 1 次，避免触发 15 分钟锁定） |
| cloud | A-26 | 反 | LAN-only 端点在 personal 不可用 | ✅ | ip-claim=401 |
| cloud | B-37 | 反 | 未认证 SSE | ✅ | 匿名 SSE status=401 |
| cloud | E-11 | 正 | 静态资源 no-cache | ✅ | cache-control=no-cache |
| local | B-43 | 正 | 证书指纹与服务端自报一致（固定校验基准） | ✅ | sha256=b85b7b9f046ba0ce… |
| cloud | B-43 | 正 | 证书指纹与服务端自报一致（固定校验基准） | ✅ | sha256=7babc1507a148455… |
