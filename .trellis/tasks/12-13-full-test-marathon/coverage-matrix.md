# 覆盖矩阵（测试报告数据源）

> 状态：✅ 通过 / ❌ 失败(→findings) / ⏭ 跳过(原因) / ⬜ 未测。证据 = 命令或 findings 链接。
> 路由清单：2026-12-13 00:5x 由主会话 grep server/src/server.js 全量盘点（约 90 条 app.get/post/delete/put）。
> CLI 子命令清单：grep ll.mjs main() switch，共 25 个一级命令。

## 1. 接口 API（server/src/server.js，3778 行）

| 区块 | 路由（实测盘点） | 正向 | 反向 | 用例/证据 |
|---|---|---|---|---|
| 健康/信息 | GET /api/health；GET /api/server/info | ⬜ | ⬜ | |
| 认证 | POST /api/auth/guest、guest/profile、master-login、logout、admin-logout、demote、ssh-challenge、ssh-claim；POST /api/internal/ssh-approve；GET/POST /api/auth/ip-claim；POST device-login、device-token-login；GET /api/auth/me | ⬜ | ⬜ | |
| 配对 | POST /api/pair/request；GET /api/pair/status/:id、/api/pair/pending(owner)；POST /api/pair/:id/decide(owner)、/api/pair/qr-create(owner)；GET /pair/:token + install.sh/ps1/cmd + bundle.json；POST /api/devices/register-mobile(owner) | ⬜ | ⬜ | |
| 设备 | GET /api/devices；POST self-enroll、provision(admin)、:id/merge-into/:toId(admin)、:id/lifecycle、:id/label、:id/presence、:id/rotate-token(admin)、:id/wake；GET :id/label-history；POST :id/avatar；GET :id/guests、POST :id/guests/block、:id/guests/accept；DELETE /api/devices/:id(admin) | ⬜ | ⬜ | |
| 文本 | POST/GET /api/devices/:id/text | ⬜ | ⬜ | |
| 执行 | POST /api/devices/:id/exec（scope=exec） | ⬜ | ⬜ | |
| 小程序 | GET /api/devices/:id/apps（read）；POST /api/devices/:id/apps/:appId/run（exec） | ⬜ | ⬜ | |
| 文件 | GET /api/devices/:id/files、file-roots；POST upload、download | ⬜ | ⬜ | |
| 消息 | GET /api/devices/:id/messages、participants、messages/:msgId/file；DELETE messages/:msgId(read)、DELETE messages(admin) | ⬜ | ⬜ | |
| 存储 | GET /api/devices/:id/storage；GET /api/storage/stats(admin)；POST /api/storage/cleanup(admin)、:id/storage/clean(admin) | ⬜ | ⬜ | |
| 传输 | GET /api/transfers；POST /api/transfers/:id/cancel；GET /api/transfers/:id/file；GET/PUT /transfer/:token（agent 拉推） | ⬜ | ⬜ | |
| 授权 | POST /api/grants/request；GET status/:id、self、(owner)list；POST /:id/decide(owner)；DELETE /:grantId | ⬜ | ⬜ | |
| 凭证 | POST /api/tokens/requests；GET self、pending(owner)、requests/:id/status、(owner)list；POST decide(owner)、(owner)create、/api/skills/provision(owner)；DELETE /:name | ⬜ | ⬜ | |
| 事件 | GET /api/events（SSE，read） | ⬜ | ⬜ | |
| CA/部署 | GET /ca.crt、ca/install-ca.ps1、ca/install-ca.sh；GET /install/:setupToken、/setup/:token/install.cmd|.ps1|bundle.json|install.sh|agent.exe|package.zip；GET /agent/manifest、/agent/exe；GET /skill-setup/:token（+ install.ps1/sh、raw/:file、package.zip） | ⬜ | ⬜ | |

反向维度核对（每行至少覆盖适用项）：__guest 403 / 无 scope / 设备离线 503 / Grant 缺失-过期-吊销 / 坏参数 400 / 错误码契约 / 限流__

## 2. CLI（skills/locallink/scripts/ll.mjs，25 个一级命令）

实测盘点（main() switch）：doctor / devices / networks / send-text / get-text / ls / roots / push / pull / exec / history / wake / label / avatar / transfers / storage / guests / pair / grant / token / login / whoami / info / device / local

| 子命令组 | 命令 | 正向 | 反向 | 用例/证据 |
|---|---|---|---|---|
| 诊断/会话 | doctor / devices / whoami / info / login / device / local | ⬜ | ⬜ | |
| 消息/文件 | send-text / get-text / ls / roots / push / pull | ⬜ | ⬜ | |
| 生命周期 | wake / label / avatar / networks / guests | ⬜ | ⬜ | |
| 管理 | grant(request/wait/list/revoke/pending/approve/deny) / token(request/wait/list/…) / pair / transfers / storage / history / exec | ⬜ | ⬜ | |
| 反向专项 | 未知参数 / 缺参数 / 设备不存在 / 不可达 profile / 退出码（E_DENY=3 其余=1） | ⬜ | ⬜ | |

注：退出码契约已在源码确认：E_DENY → exit 3，其它错误 → exit 1，E_USAGE 提示 HELP。测试按此断言。

## 3. UI 自动化（web/，桌面 ≥1280 + 移动 375）

| 区域 | 场景 | 状态 | 用例/证据 |
|---|---|---|---|
| 登录/会话 | 登录、访客态、设备认领 | ⬜ | |
| 聊天视图 | 发文本/文件/图片、拖拽、粘贴、进度 | ⬜ | |
| 列表视图 | 文件表、搜索、类型筛选、排序、批量下载 | ⬜ | |
| 路径浏览 | 📁 位置下拉、⬆ 上一级、越界 E_DENY 提示、窄屏 | ⬜ | |
| 小程序视图 | 清单卡片、参数表单、运行日志、访客不可见 | ⬜ | |
| 传输/命令历史 | 组聚合显示（12-10 特性） | ⬜ | |
| 设置/CA | ⚙️ 菜单、CA 一键安装、失败交接 | ⬜ | |
| 错误态 | 离线空态、无授权引导、网络断提示 | ⬜ | |

## 4. 性能

| 项 | 阈值建议 | 状态 | 用例/证据 |
|---|---|---|---|
| agent 大目录扫描心跳 | 扫描期间 0 掉线、事件循环滞后 <50ms | ⬜ | |
| 消息列表 10k 条渲染 | <200ms（参考 grouping-test 先例 50ms 断言） | ⬜ | |
| 并发传输 5 路 | 全部完成、无句柄泄漏 | ⬜ | |
| SSE 广播风暴 | 100 设备事件扇出不拖垮单连接 | ⬜ | |
| file.roots 冷启 | <200ms（26 盘符 stat） | ⬜ | |

## 5. 易用性 / 界面打磨（polish 判定，PRINCIPLES §文案诚实）

| 项 | 状态 | 记录 |
|---|---|---|
| 全量文案诚实性走查（空态/错误态/进度） | ⬜ | |
| 窄屏 ≤560 走查 | ⬜ | |
| 移动端 4 Tab + PWA | ⬜ | |
| 键盘可达性（Esc/Enter/Tab 顺序） | ⬜ | |

## 6. 代码质量

| 项 | 状态 | 记录 |
|---|---|---|
| 转义红线扫描（innerHTML/insertAdjacentHTML grep + 人工复核） | ⬜ | |
| 错误信封一致性（grep res.json 无 ok:） | ⬜ | |
| 审计日志完整性（exec/apps/transfer 全留痕） | ⬜ | |
| 零构建约束（grep import 外部域/CDN） | ⬜ | |

## 7. 架构整洁

| 项 | 状态 | 记录 |
|---|---|---|
| server.js 60 行边界扫描 | ⬜ | |
| 双端 RPC 一致性（file.* / text.* / exec.* 对照） | ⬜ | |
| web 模块依赖方向（components 不反向 import app） | ⬜ | |

## 覆盖度汇总（P7 自动统计）

- 用例总数：0 / 通过：0 / 失败：0 / 跳过：0
- 发现：P0=0 P1=0 P2=0 P3=0（→ findings/）
- 修复：0 / 待决策：0（→ decisions.md）
