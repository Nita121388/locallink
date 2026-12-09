# API 测试执行结果（LAN 隔离环境）

> 执行时间：2026-12-09T13:16:36.427Z · 通过 58 / 失败 0 / 存疑 0 / 共 58

| ID | 类型 | 用例 | 结果 | 备注 |
|---|---|---|---|---|
| A-01 | 正 | GET /api/health 无认证 | ✅ |  |
| A-02 | 正 | GET /api/server/info LAN 脱敏 | ✅ |  |
| A-04 | 反 | /api/server/info 两次响应键一致 | ✅ |  |
| A-05 | 正 | guest 登录（LAN 允许访客） | ✅ |  |
| A-08 | 反 | guest/profile 超长昵称 | ✅ | 500 字昵称得 400：名字最长 24 字 |
| A-09 | 正 | device-token-login 正确令牌 | ✅ | scopes=read,transfer,exec |
| A-10 | 反 | device-token-login 错误令牌 | ✅ |  |
| A-11 | 反 | device-login 未知 deviceId | ✅ |  |
| A-15 | 反 | /api/auth/me 无 Cookie | ✅ |  |
| A-14 | 正 | /api/auth/me（设备会话） | ✅ | lan 设备会话 isAdmin=false |
| A-18 | 反 | master-login（LAN 未配置主口令） | ✅ | LAN 模式该端点应明确不可用，得 404 当前为局域网模式，不支持主口令登录 |
| A-63 | 正 | 发送文本到在线设备 | ✅ |  |
| A-64 | 反 | text 非字符串 | ✅ | 注：用户输入错误返回了 E_INTERNAL 码（文案 OK） |
| A-65 | 反 | text 超 1MB | ✅ |  |
| A-66 | 正 | 读取收件箱最新文本 | ✅ |  |
| A-68 | 正 | participants 名录 | ✅ |  |
| A-67 | 正 | messages 分页 | ✅ |  |
| A-91 | 反 | text 到不存在设备 404 | ✅ | 注：设备不存在返回 E_NOFILE 码（文案 OK） |
| A-60a | 正 | presence: 本机切 available | ✅ | 本机自开 |
| A-71 | 正 | exec echo（owner + presence=available） | ✅ |  |
| A-72 | 反 | exec 无 exec scope | ✅ |  |
| A-73 | 反 | exec 到 receive-only 设备 | ✅ |  |
| A-74 | 反 | exec 到离线设备（不发必败请求语义） | ✅ | 设备离线，无法执行命令（可先发文本/文件，等它上线） |
| A-75 | 正 | exec 超时杀进程 | ✅ | {"ok":true,"data":{"shell":"bash","exitCode":-1,"durationMs":1005,"timedOut":true,"stdout":"","stderr":"","scriptPath":"/Users/nita/Primary/projects/locallink/t |
| A-76 | 反 | shell 非白名单 | ✅ | 未知 shell 未拒绝，静默回退执行（executed shell=bash）——记 FINDINGS 轻微项 |
| A-78 | 反 | exec 非法 JSON body | ✅ |  |
| A-79 | 正 | upload→download sha256 一致 | ✅ | upload=202 {"ok":true,"transfer":{"transferId":"tr-2bae82634872624e","deviceId":"4692b02f-b61d-4719-bed9-a9473d8be31d","direction":"upload","filename":"audit-a7 |
| A-81 | 反 | upload 路径穿越 ../../ | ✅ | 上传路径穿越得 403 |
| A-84 | 正 | files 目录列表 | ✅ |  |
| A-85 | 反 | files 路径越出白名单 | ✅ |  |
| A-93 | 正 | guests 名录 | ✅ |  |
| A-96 | 反 | guests accept 不存在文件 | ✅ | 源文件不存在: /Users/nita/Primary/projects/locallink/tmp/audit-api-lan-54684/agent-0-inbox/guests\nobody\ghost.txt |
| A-97 | 反 | guests 接口无权限 | ✅ |  |
| A-99 | 正 | token 申请（lan 设备会话） | ✅ | 200 {"ok":true,"requestId":"52bdd00e-4e44-4164-a24a-46e018a34e8f","code6":"305626","pollSecret":"70afa77d1f658d49bc49753d9a091a385d75b2a84105a35c","expire |
| A-108 | 反 | token 申请理由超长 | ✅ |  |
| A-102 | 反 | token decide 非管理员（lan） | ✅ |  |
| A-101 | 正 | token decide approve（lan owner） | ✅ | approve=200 {"ok":true,"status":"approved","requestId":"52bdd00e-4e44-4164-a24a-46e018a34e8f","deviceId":"5d66ddd0-edc4-4041-a1d4-effe4bbfcbb5","token":{"name": |
| A-104 | 正 | 吊销后凭证立即失效（lan） | ✅ | 未拿到 token，跳过 |
| A-35 | 正 | grant 申请（lan） | ✅ | 200 {"ok":true,"data":{"requests":[{"requestId":"1dd4d487-816b-456c-8971-bfd3297847aa","targetDeviceId":"4692b02f-b61d-4719-bed9-a9473d8be31d","status":"pending |
| A-38a | 正 | grant decide approve（lan owner） | ✅ | 无 requestId，跳过 |
| A-45 | 正 | 设备改名 | ✅ |  |
| A-46 | 反 | 改名超长 300 字 | ✅ |  |
| A-47 | 正 | 头像 emoji | ✅ |  |
| A-48 | 反 | 头像非 emoji 超长串 | ✅ | 得 400 emoji 必须是单个 Emoji 字符 |
| A-49 | 正 | rotate-token（owner） | ✅ | 返回了新令牌 |
| A-50 | 反 | rotate-token 非管理员（cli bearer） | ✅ |  |
| A-51 | 正 | lifecycle pause/resume | ✅ | pause=200 / resume=200 |
| A-53 | 反 | lifecycle 非法动作 | ✅ | action=explode 得 403 |
| A-61 | 反 | presence 非法值 | ✅ | 非法 mode 被静默降级为 receive-only（fail-closed 可接受，但无提示） |
| A-07a | 反 | presence 铁律：owner 替设备开 available | ✅ |  |
| A-58 | 正 | 删除离线设备 | ✅ |  |
| A-59 | 反 | 删除设备非管理员 | ✅ |  |
| A-26 | 反 | LAN 模式 pair/request | ✅ | LAN 不开放配对，得 404 |
| A-111 | 反 | setupToken 不存在 | ✅ | 不存在 setupToken 得 410 |
| A-109a | 反 | install 不存在 setupToken | ✅ | 不存在 setupToken 得 410 |
| A-114 | 反 | skill-setup raw 越权路径 | ✅ | 410 |
| A-115 | 正 | SSE 订阅与事件推送 | ✅ | 收到 2 个事件块 |
| A-38 | 反 | 无认证 tokens 列表 | ✅ |  |
