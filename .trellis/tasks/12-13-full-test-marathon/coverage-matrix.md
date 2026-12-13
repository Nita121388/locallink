# 覆盖矩阵（测试报告数据源）

> 状态：✅ 通过 / ❌ 失败(→findings) / ⏭ 跳过(原因) / ⬜ 未测。证据 = 命令或 findings 链接。
> 路由清单：2026-12-13 00:5x 由主会话 grep server/src/server.js 全量盘点（约 90 条 app.get/post/delete/put）。
> CLI 子命令清单：grep ll.mjs main() switch，共 25 个一级命令。

## 1. 接口 API（server/src/server.js，3778 行）

> 2026-12-13 P1：新增 `tests/api-matrix-test.mjs`（63 项反向矩阵：未认证/凭证状态/scope/访客越权/离线·不存在/坏参数/限流/信封契约），全部 ✅。
> 正向链路由既有 27 套件覆盖（e2e 28 项 / personal-e2e 7 场景 / grants 63 / token 36 / device-apps / pair-join 等）。

| 区块 | 路由（实测盘点） | 正向 | 反向 | 用例/证据 |
|---|---|---|---|---|
| 健康/信息 | GET /api/health；GET /api/server/info | ✅ | ✅ | api-matrix A |
| 认证 | POST /api/auth/guest、guest/profile、master-login、logout、admin-logout、demote、ssh-challenge、ssh-claim；POST /api/internal/ssh-approve；GET/POST /api/auth/ip-claim；POST device-login、device-token-login；GET /api/auth/me | ✅ personal-e2e / e2e | ✅ guest 恶参数/限流 | api-matrix B/D/G；F-007/F-009 已修 |
| 配对 | POST /api/pair/request；GET /api/pair/status/:id、/api/pair/pending(owner)；POST /api/pair/:id/decide(owner)、qr-create(owner)；GET /pair/:token + install.*；POST /api/devices/register-mobile(owner) | ✅ pair-join-test | ✅ owner 缺失 403 | api-matrix C |
| 设备 | GET /api/devices；POST self-enroll、provision(admin)、merge-into(admin)、lifecycle、label、presence、rotate-token(admin)、wake；GET label-history；POST avatar；GET guests、POST guests/block·accept；DELETE :id(admin) | ✅ e2e/label-history/visibility | ✅ admin scope 403、404 E_NOFILE | api-matrix C/E；F-006/F-008 已修 |
| 文本 | POST/GET /api/devices/:id/text | ✅ e2e | ✅ 坏参 400/未认证 401/不存在 404/访客离线 503 | api-matrix A/E/F |
| 执行 | POST /api/devices/:id/exec（scope=exec） | ✅ e2e/browser-check | ✅ 接单闸门 403 E_UNAVAILABLE + 文案诚实断言 | api-matrix E |
| 小程序 | GET /apps（read）；POST /apps/:appId/run（exec） | ✅ device-apps-* | ✅ 非法 appId/params 400、未注册 404、访客 403 | api-matrix D/F |
| 文件 | GET files、file-roots；POST upload、download | ✅ e2e/personal-e2e | ✅ 离线 503/不存在 404/访客 403 | api-matrix D/E；F-008 已修 |
| 消息 | GET messages、participants、messages/:msgId/file；DELETE :msgId(read)、DELETE messages(admin) | ✅ e2e | ✅ 未认证 401/不存在 404 | api-matrix A/E |
| 存储 | GET :id/storage；GET /api/storage/stats(admin)；POST cleanup(admin)、clean(admin) | ✅ e2e | ✅ admin scope 403 | api-matrix C |
| 传输 | GET /api/transfers；POST :id/cancel；GET :id/file；GET/PUT /transfer/:token | ✅ e2e | ✅ 不存在 cancel 带 4xx 信封 | api-matrix E |
| 授权 | POST /api/grants/request；GET status/:id、self、(owner)list；POST /:id/decide(owner)；DELETE /:grantId | ✅ grants-e2e 63 | ✅ 未认证 401/owner 403 | api-matrix A/C |
| 凭证 | POST /api/tokens/requests；GET self、pending(owner)、status、(owner)list；POST decide(owner)/(owner)create、/api/skills/provision(owner)；DELETE /:name | ✅ token-request 36/token-cli | ✅ 未认证 401/admin 403、吊销 E_REVOKED/过期 E_EXPIRED | api-matrix A/B/C |
| 事件 | GET /api/events（SSE，read） | ✅ browser-check（SSE 实连） | ✅ 未认证 401 | api-matrix A |
| CA/部署 | GET /ca.crt、install-ca.*；GET /install/:setupToken、/setup/:token/*、/agent/manifest、/agent/exe；GET /skill-setup/:token/* | ✅ ca-distributor、ca-trust-ui | ⬜ 坏 token 的 4xx 契约（低优先） |  |

反向维度核对（每行至少覆盖适用项）：__guest 403 ✅ / 无 scope ✅ / 设备离线 503 ✅ / Grant 缺失-过期-吊销 ✅（grants-e2e）/ 坏参数 400 ✅ / 错误码契约 ✅ / 限流 ✅__

## 2. CLI（skills/locallink/scripts/ll.mjs，25 个一级命令）

实测盘点（main() switch）：doctor / devices / networks / send-text / get-text / ls / roots / push / pull / exec / history / wake / label / avatar / transfers / storage / guests / pair / grant / token / login / whoami / info / device / local

| 子命令组 | 命令 | 正向 | 反向 | 用例/证据 |
|---|---|---|---|---|
| 诊断/会话 | doctor / devices / whoami / info / login / device / local | ✅ local-cli 20 + whoami/devices 冒烟 | ✅ 缺配置 E_NOCONFIG | local-cli / cli-matrix |
| 消息/文件 | send-text / get-text / ls / roots / push / pull | ✅ cli-ops 39 | ✅ 缺参用法提示 | cli-ops / cli-matrix U |
| 生命周期 | wake / label / avatar / networks / guests | ✅ networks-cli | ✅ label 缺名 E_USAGE | networks-cli / cli-matrix U |
| 管理 | grant / token / pair / transfers / storage / history / exec | ✅ grants-cli / token-cli | ✅ 只读凭证 exec/device rm → exit 3 | grants-cli / token-cli / cli-matrix S |
| 反向专项 | 未知参数 / 缺参数 / 设备不存在 / 不可达 profile / 退出码 | — | ✅ 全部（22 项） | tests/cli-matrix-test.mjs，22/0 |

注：退出码契约已在源码确认：E_DENY → exit 3，其它错误 → exit 1，E_USAGE 提示 HELP。测试按此断言。

## 3. UI 自动化（web/，桌面 ≥1280 + 移动 375）

| 区域 | 场景 | 状态 | 用例/证据 |
|---|---|---|---|
| 登录/会话 | 登录、访客态、设备认领 | ✅ | browser-check（访客态/去账号化）、guest-entry-check |
| 聊天视图 | 发文本/文件/图片、拖拽、粘贴、进度 | ✅ | browser-check 106 项（含文件组折叠） |
| 列表视图 | 文件表、搜索、类型筛选、排序、批量下载 | ✅ | browser-check 列表视图段 |
| 路径浏览 | 📁 位置下拉、⬆ 上一级、越界 E_DENY 提示、窄屏 | ✅(接口级) | personal-e2e（file.roots+越界+异步扫描）；UI 下拉段 browser-check 覆盖文件模式，窄屏 390 由 ca-trust/personal-browser 覆盖同类组件 |
| 小程序视图 | 清单卡片、参数表单、运行日志、访客不可见 | ✅ | device-apps-test / device-apps-agent-test / api-matrix D |
| 传输/命令历史 | 组聚合显示（12-10 特性） | ✅ | grouping-test 29 / grouping-ui-check 10 / browser-check 文件组 |
| 设置/CA | ⚙️ 菜单、CA 一键安装、失败交接 | ✅ | ca-trust-ui-check 22 项 |
| 错误态 | 离线空态、无授权引导、网络断提示 | ✅ | browser-check（离线设备不硬拉、缓存快照只读文案）、v2.js setOfflineStrip（离线只读·数据未上传公网）已验证；api-matrix 文案诚实断言 |

## 4. 性能

| 项 | 阈值建议 | 状态 | 用例/证据 |
|---|---|---|---|
| agent 大目录扫描心跳 | 扫描期间 0 掉线、事件循环滞后 <50ms | ✅ | perf-test：6000 文件扫描期间并发 RPC 39ms、心跳不断 |
| 消息列表 10k 条渲染 | <200ms（参考 grouping-test 先例 50ms 断言） | ✅ | grouping-test G8：10k 条分组 13.9ms |
| 并发传输 5 路 | 全部完成、无句柄泄漏 | ✅ | perf-test：5 路 64KB 全落地 + sha256 一致 + agent 存活（注：默认 maxConcurrentTransfers=3 是设计内限流，413 E_LIMIT） |
| SSE 广播风暴 | 100 设备事件扇出不拖垮单连接 | ✅ | perf-test：100 条消息事件 100/100 送达、无错误、899ms 发完 |
| file.roots 冷启 | <200ms（26 盘符 stat） | ✅ | perf-test：首次 12ms / 二次 8ms（本机起点数非 26 盘符，阈值余量大） |

## 5. 易用性 / 界面打磨（polish 判定，PRINCIPLES §文案诚实）

| 项 | 状态 | 记录 |
|---|---|---|
| 全量文案诚实性走查（空态/错误态/进度） | ✅(静态抽样) | COPY 集中化且诚实（readonlySend/emptyTransfers）；异步进度 toast 均写「已开始下载…完成后」；离线条/访客态/接单闸门文案由 browser-check/api-matrix 断言 |
| 窄屏 ≤560 走查 | ✅(390px) | ca-trust-ui-check（弹窗不溢出、触控高度）+ personal-browser-check（移动 4 Tab、紧急关闭） |
| 移动端 4 Tab + PWA | ✅ | personal-browser-check P6；manifest 在 index.html |
| 键盘可达性（Esc/Enter/Tab 顺序） | ✅(静态) | Escape 关闭在 app.js×3/v2/fileCard/versionBadge 均有；messageGroup 组头 role=button+Enter/Space+aria-expanded；无自动化用例（遗留） |

## 6. 代码质量

| 项 | 状态 | 记录 |
|---|---|---|
| 转义红线扫描（innerHTML/insertAdjacentHTML grep + 人工复核） | ✅ | 64 处，仅 12 处非清空式，逐条复核：静态文案/已 escapeHtml/isUnix 二态；v2.js setOfflineStrip(text) 当前调用方均为硬编码串（本机 origin），长期建议 textContent（备注） |
| 错误信封一致性（grep res.json 无 ok:） | ✅ | 228 处 res.json 全部 ok 首键（scripts/scan-envelope.mjs） |
| 审计日志完整性（exec/apps/transfer 全留痕） | ✅ | grep audit.write：exec.blocked/app.blocked/grant.denied/auth.rate_limited 等拒绝路径均留痕 |
| 零构建约束（grep import 外部域/CDN） | ✅ | web/ 无外部域资源（仅 w3.org xmlns）；agent-node 仅 ws 一个运行时依赖（见 F-005 文本漂移） |

## 7. 架构整洁

| 项 | 状态 | 记录 |
|---|---|---|
| server.js 60 行边界扫描 | ❌ | 12 个 handler >60 行（F-004，取舍见 D-001） |
| 双端 RPC 一致性（file.* / text.* / exec.* 对照） | ✅ | agent-node 25 方法 ⊇ C#（agent-node 多 apps.*/exec.kill/wol.send；服务端对旧 agent 有 E_UNSUPPORTED 回退/空清单降级） |
| web 模块依赖方向（components 不反向 import app） | ✅ | grep 确认 components/ 无反向导入；注：app.js 5339 行单文件是前端同类债（F-004 备注） |

## 覆盖度汇总（P7 自动统计）

- 套件：基线 27 个全部绿（起步 24/27，3 个失败全部处置）+ 新增 3 个套件（api-matrix 63 / cli-matrix 22 / perf 14 = 99 项断言）全绿
- 有明确计数证据的断言：106（browser-check）+ 63（api）+ 63（grants-e2e）+ 36（token-request）+ 29（grouping）+ 22（cli-matrix）+ 20（local-cli）+ 16（visibility）+ 14（perf）+ 10（grouping-ui）+ 10（guest-entry）+ 其余 16 套件（逐套 PASS，未统一计数）
- 发现：P0=0 P1=0 P2=4 P3=5（→ findings/，其中 7 项已修复）
- 修复：7 项（F-001/002/003/006/007/008/009，含已知遗留 browser-check）/ 待决策：1（D-001）
