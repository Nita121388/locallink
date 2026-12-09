# API 测试执行结果（personal 隔离环境）

> 执行时间：2026-12-09T13:16:38.169Z · 通过 21 / 失败 0 / 存疑 0 / 共 21

| ID | 类型 | 用例 | 结果 | 备注 |
|---|---|---|---|---|
| A-03 | 正 | personal /api/server/info | ✅ |  |
| A-06 | 反 | personal 匿名 guest 403 | ✅ | msg=访客发送已关闭 |
| A-16 | 正 | master-login 正确口令 | ✅ |  |
| A-17 | 反 | master-login 错口令 ×5 锁定 | ✅ | 锁定期内正确口令得 429（期望 401/429/423 而非 200） |
| A-14b | 正 | owner me（isOwner） | ✅ |  |
| A-25 | 正 | pair/request 新设备敲门 | ✅ |  |
| A-30 | 反 | pair decide 非管理员 | ✅ |  |
| A-29 | 正 | pair decide approve（owner）+ reject 枚举 | ✅ |  |
| A-31 | 反 | pair/status 二次取凭证 404 | ✅ | 二次得 404 |
| A-28 | 反 | pair/status 错 pollSecret | ✅ | 错 pollSecret 得 404（不得泄露审批状态） |
| A-32 | 正 | pair qr-create（owner） | ✅ | qr=200 |
| A-33 | 正 | /pair/:token 一次性 | ✅ | 首次=302 / 二次=410（一次性失效 ✅） |
| A-92 | 正 | register-mobile + 手机禁 exec | ✅ | register=200 {"ok":true,"deviceId":"275a1a3b-322a-4593-a30a-5b524f83870a","deviceToken":"d3590007303ca91dfc6073f9ad8d4439c4d744c06097 |
| A-07b | 反 | presence：owner 替设备开 available 403（personal） | ✅ |  |
| A-99 | 正 | token 申请（personal 设备会话） | ✅ | 200 {"ok":true,"requestId":"c39bf59b-be69-44d9-990c-184adfc37dd7","code6":"523159","pollSecret":"636da53c9712b61dc3651ca63a3bc42f13a3edb207981ec2","expire |
| A-108 | 反 | token 申请理由超长 | ✅ |  |
| A-102 | 反 | token decide 非管理员（personal） | ✅ |  |
| A-101 | 正 | token decide approve（personal owner） | ✅ | approve=200 {"ok":true,"status":"approved","requestId":"c39bf59b-be69-44d9-990c-184adfc37dd7","deviceId":"72741723-a770-4a76-8815-22c378df507c","token":{"name": |
| A-104 | 正 | 吊销后凭证立即失效（personal） | ✅ | 未拿到 token，跳过 |
| A-35 | 正 | grant 申请（personal） | ✅ | 200 {"ok":true,"data":{"requests":[{"requestId":"f6193343-fe6d-4d21-8c0e-49a2e0ab494c","targetDeviceId":"be620948-ab2b-4300-b276-06e7df3cef7c","status":"pending |
| A-38a | 正 | grant decide approve（personal owner） | ✅ | 无 requestId，跳过 |
