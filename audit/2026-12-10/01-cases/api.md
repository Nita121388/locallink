# 接口用例设计（A-xx）

> 通用约定：`正` = 合法输入期望成功；`反` = 非法/越权输入期望明确错误（401/403/404/400 + 三段式错误文案）。
> 错误文案必须三段式（friendlyError 体系）：现象 → 原因 → 怎么办。裸错误码/裸 JSON 报错算缺陷。

## 1. 健康与信息（A-01..A-04）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| A-01 | 正 | GET /api/health 无认证 | 200 `{ok:true}` |
| A-02 | 正 | GET /api/server/info LAN 模式 | `serverMode:"lan"`、`personal:false`；不含 masterHash/cloudOrigin 等敏感字段 |
| A-03 | 正 | GET /api/server/info personal 模式 | `personal:true`、`guestEnabled:false`、`masterConfigured:true`、pairing.enabled=true |
| A-04 | 反 | GET /api/server/info 反复刷 | 字段集稳定（两次响应键一致，不随会话变化） |

## 2. 认证与会话（A-05..A-24）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| A-05 | 正 | POST /api/auth/guest（LAN 开启访客）| 200 签发访客 Cookie，`HttpOnly` |
| A-06 | 反 | POST /api/auth/guest（personal 模式）| 403 明确「个人网已关闭匿名访客」 |
| A-07 | 正 | POST /api/auth/guest/profile 改昵称 | 200，昵称更新 |
| A-08 | 反 | guest/profile 昵称 500 字 | 400/裁剪提示（不能 500） |
| A-09 | 正 | POST /api/auth/device-login（设备 ID+token）| 200 签发设备会话 |
| A-10 | 反 | device-login 错 token | 401，文案与「设备不存在」区分 |
| A-11 | 反 | device-login 不存在的 deviceId | 401，不泄露「哪台存在」 |
| A-12 | 正 | POST /api/auth/device-token-login（轮换后新 token）| 200 |
| A-13 | 反 | device-token-login 旧 token（已轮换）| 401（rotate-token 后旧令牌立即失效） |
| A-14 | 正 | GET /api/auth/me（管理员会话）| 200 含 role:admin/owner、可见审批入口 |
| A-15 | 反 | GET /api/auth/me 无 Cookie | 401/匿名身份，不 500 |
| A-16 | 正 | POST /api/auth/master-login 正确主口令（personal）| 200 Set-Cookie 365 天 |
| A-17 | 反 | master-login 错口令 ×5 | 第 5 次起 429/锁 15 分钟，文案说人话 |
| A-18 | 反 | master-login 错口令（LAN 未配置主口令）| 明确「未设置主口令」，不误报「口令错误」 |
| A-19 | 正 | POST /api/auth/demote 管理员降级 | 200，会话降级后 /api/auth/me 不再是 admin |
| A-20 | 反 | demote 非管理员调用 | 403 |
| A-21 | 正 | POST /api/auth/admin-logout | 200，之后管理接口 401 |
| A-22 | 正 | POST /api/auth/logout | 200，会话清除 |
| A-23 | 正 | POST /api/auth/ip-claim 本机 IP 认领 | 200 拿管理员会话 |
| A-24 | 正 | GET /api/auth/ip-claim 查询认领状态 | 与 POST 结果一致 |

## 3. 设备网配对 personal（A-25..A-34）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| A-25 | 正 | POST /api/pair/request 新设备敲门 | 200 `{requestId, code6, pollSecret, expiresAt}`；SSE 推 `pair.request` |
| A-26 | 反 | pair/request 在 LAN 模式 | 403（LAN 不开放配对） |
| A-27 | 正 | GET /api/pair/status/:id + pollSecret | 200 pending → approved |
| A-28 | 反 | pair/status 错 pollSecret | 404/403，不泄露审批状态 |
| A-29 | 正 | POST /api/pair/:id/decide approve（Owner）| 200；状态接口立即变 approved，一次性发合体安装凭证 |
| A-30 | 反 | decide 非管理员 | 403 |
| A-31 | 正 | pair/status 获批第二次取凭证 | 404（二次失效） |
| A-32 | 正 | POST /api/pair/qr-create（Owner）| 200 一次性 token 5 分钟 |
| A-33 | 正 | GET /pair/:token 首次 | 200 安装页；再刷 | 404 |
| A-34 | 反 | GET /pair/:token/install.sh 错误 certSha256 | 拒绝并提示指纹不符 |

## 4. 设备授权 grant（A-35..A-42）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| A-35 | 正 | POST /api/grants/request 申请 | 201 pending；SSE 通知管理员 |
| A-36 | 反 | 管理员给自己拥有的设备申请授权 | 应拒绝（自批禁止）或不需要授权——按设计验证 |
| A-37 | 正 | POST /api/grants/:id/decide approve --days N | 200；N 天后过期 |
| A-38 | 反 | decide 非管理员 | 403 |
| A-39 | 正 | DELETE /api/grants/:grantId 吊销 | 200；立即失去越权操作能力 |
| A-40 | 正 | GET /api/grants/self | 只见自己的授权 |
| A-41 | 反 | 无授权设备对他人设备 text/exec | 403 明确「需先申请授权」 |
| A-42 | 正 | 授权过期后操作 | 403，提示已过期 |

## 5. 设备管理（A-43..A-62）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| A-43 | 正 | GET /api/devices | 200 数组含 online/label/avatar |
| A-44 | 正 | POST /api/devices/self-enroll | 200 新设备注册 |
| A-45 | 正 | POST /api/devices/:id/label 改名 | 200，全站同步（消息/参与者/顶栏） |
| A-46 | 反 | label 名字 300 字 | 400/限长 |
| A-47 | 正 | POST /api/devices/:id/avatar 合法 emoji | 200 |
| A-48 | 反 | avatar 非 emoji（超长字符串）| 400/限长 |
| A-49 | 正 | POST /api/devices/:id/rotate-token（管理员）| 200 新 token；旧会话失效 |
| A-50 | 反 | rotate-token 非管理员 | 403 |
| A-51 | 正 | POST /api/devices/:id/lifecycle pause | 200 状态变 paused，不再接单 |
| A-52 | 正 | lifecycle resume | 200 恢复 |
| A-53 | 反 | lifecycle 非法动作 | 400 |
| A-54 | 正 | POST /api/devices/provision --agentless | 200 签发身份 |
| A-55 | 正 | POST /api/devices/:from/merge-into/:to | 200 消息/记录并入新身份 |
| A-56 | 反 | merge 目标设备不存在 | 404 |
| A-57 | 反 | merge 非管理员 | 403 |
| A-58 | 正 | DELETE /api/devices/:id（管理员 + --yes）| 200 连带清授权 |
| A-59 | 反 | DELETE 非管理员 | 403 |
| A-60 | 正 | POST /api/devices/:id/presence 三态 | 200；receive-only 时 exec 被拒 |
| A-61 | 反 | presence 非法值 | 400 |
| A-62 | 正 | POST /api/devices/:id/wake 离线设备 | 202/等待语义，不上限时长阻塞 |

## 6. 消息与文本（A-63..A-70）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| A-63 | 正 | POST /api/devices/:id/text | 200 落库，SSE 推送 |
| A-64 | 反 | text 空/空白字符串 | 400 |
| A-65 | 反 | text 10MB | 400/413 限长提示 |
| A-66 | 正 | GET /api/devices/:id/text 收件箱最新 | 200 |
| A-67 | 正 | GET /api/devices/:id/messages 分页 | 200 逆序 + 分页游标 |
| A-68 | 正 | GET /api/devices/:id/participants | 200 去重人名列表 |
| A-69 | 反 | 对他人设备读消息（无 grant）| 403 |
| A-70 | 正 | GET /api/devices/:id/messages/:msgId/file | 200 带正确 Content-Type |

## 7. 远程执行 exec（A-71..A-78）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| A-71 | 正 | exec echo（admin scope + exec 开关开）| 200 exitCode/stdout/stderr/durationMs |
| A-72 | 反 | exec 无 exec scope 的 token | 403 |
| A-73 | 反 | exec 设备 presence=receive-only | 403 明确「设备已切仅收发」 |
| A-74 | 反 | exec 离线设备 | 503 提示离线（不悬挂） |
| A-75 | 正 | exec timeoutMs=1000 + sleep 5 | timedOut:true，进程组被杀 |
| A-76 | 反 | shell 非白名单（如 "fish"）| 400 |
| A-77 | 正 | 输出 512KB+ | 截断标志明确 |
| A-78 | 反 | exec body 非法 JSON | 400 不 500 |

## 8. 文件传输（A-79..A-92）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| A-79 | 正 | upload 小文件 → download | sha256 一致 |
| A-80 | 正 | upload 带目标路径（白名单内）| 200 落盘 |
| A-81 | 反 | upload 目标路径 `../../etc` | 403 路径穿越拒绝 |
| A-82 | 反 | upload 超过 maxFileSizeBytes | 413，分阶段报错 |
| A-83 | 正 | upload 无 filename | 服务端生成名，不 500 |
| A-84 | 正 | GET /api/devices/:id/files 白名单根 | 200 目录列表 |
| A-85 | 反 | files 路径越出白名单 | 403 |
| A-86 | 正 | 离线设备文件先暂存服务端 | 消息可拉 `--msg` |
| A-87 | 正 | transfers 取消进行中传输 | 200 中止 |
| A-88 | 反 | download 非法 transferToken | 404/403 |
| A-89 | 正 | transferToken 过期后 download | 明确过期错误 |
| A-90 | 正 | 并发 3 上传 | 全部成功，进度独立 |
| A-91 | 反 | upload 到不存在设备 | 404 |
| A-92 | 正 | 手机访客上传（仅 text/file 权限）| exec 被禁 |

## 9. 访客隔离区（A-93..A-98）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| A-93 | 正 | GET /api/devices/:id/guests 名录 | 200 |
| A-94 | 正 | guests/block/unblock | 200；被拉黑者再发文件 403 |
| A-95 | 正 | guests/accept 接收文件 | 200 移入正式收件箱 |
| A-96 | 反 | accept 不存在的文件 | 404 |
| A-97 | 反 | guests 接口非管理员/本人 | 403 |
| A-98 | 正 | 空名录访客不再硬拉（6741c60 回归）| 空时不报错 |

## 10. 凭证审批（A-99..A-108）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| A-99 | 正 | POST /api/tokens/requests 申请 | 201 pending |
| A-100 | 正 | pending 列表（管理员）| 200 含申请人/理由/scopes |
| A-101 | 正 | decide approve | 200 签发绑定设备的凭证+到期时间 |
| A-102 | 反 | decide 非管理员 | 403 |
| A-103 | 正 | GET /api/tokens/self（申请人轮询）| 200 状态机 pending→approved |
| A-104 | 正 | DELETE /api/tokens/:name 吊销 | 200；吊销后 CLI 立即 401 |
| A-105 | 正 | GET /api/tokens（管理员）| 200 台账 |
| A-106 | 反 | GET /api/tokens 非管理员 | 403 |
| A-107 | 正 | POST /api/skills/provision 分发 | 200 一次性 token |
| A-108 | 反 | tokens/requests 理由超长 | 400/限长 |

## 11. 安装包分发（A-109..A-114）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| A-109 | 正 | GET /install/:setupToken | 200 安装页 |
| A-110 | 正 | GET /setup/:token/install.sh / .ps1 / .cmd / bundle.json | 200，Content-Type 正确 |
| A-111 | 反 | setupToken 过期/不存在 | 404 提示重新生成 |
| A-112 | 正 | GET /agent/manifest | 200 版本信息 |
| A-113 | 正 | GET /agent/exe | 200 二进制流 |
| A-114 | 反 | skill-setup/:token/raw/ 越权路径 | 403 |

## 12. SSE 事件流（A-115..A-118）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| A-115 | 正 | GET /api/events 订阅 | 200 text/event-stream，收到心跳 |
| A-116 | 正 | 发文本后收到对应事件 | 事件名与设备匹配 |
| A-117 | 反 | 未认证订阅 | 401（或降级为公开事件，按设计验证） |
| A-118 | 正 | 断开重连 | 无泄漏（服务端连接数回落） |
