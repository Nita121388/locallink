# 用户设计要求提炼（从 git 历史与文档考古）

> 来源：`git log`（03c36d0..c57245a 全 56 个 commit 的 message+body）、`README.md`、`docs/polish/REQUIREMENTS.md`、`docs/polish/RUBRIC.md`、`docs/polish/PROGRESS.md`、`docs/design/2026-12-08-设备授权-grant.md`、`docs/design/2026-12-09-CLI凭证申请审批流.md`、`docs/polish/research/copy-map.md`、`docs/design/pending-rename-windows-to-anydoor.md`。
> 本文件只写「用户要求是什么」，不写测试执行结果。

## §1 产品定位与一句话目标

**AnyDoor（工程名 LocalLink）= 设备界的微信**（`docs/polish/REQUIREMENTS.md` §0）。
在内网禁 SSH、入站端口被封的前提下，被控端主动出站自连（WSS 控制面 + HTTPS 数据面），让设备像加微信群一样加入**设备网**，收发文件/文本/执行命令就是网内消息（README 首段；`03c36d0`、`c2a3704`）。

两种部署形态同一套代码（`3054979`）：
- `lan`（默认）：公司内网，匿名访客可发消息，本机 Agent 免登
- `personal`：个人公网（如 door.break.ccwu.cc），彻底关闭匿名访客、主口令认领、配对审批

用户本次（2026-12-10）追加的两条底线：**性能好、傻瓜式**；以及 UI 铁律：**UI 即描述，文字过多 = UI 设计或数据模型有问题**。

## §2 核心设计原则（原则 → 证据 → 对本次测试的可检验含义）

| # | 原则 | 出处证据 | 可检验含义 |
|---|---|---|---|
| P1 | **傻瓜式 / 零手改配置** | README「被控端傻瓜式一键安装包」「双击一键安装.bat 5 秒看到安装并上线成功」；`0bebcfd`「数据目录成为唯一用户配置项」；`7455579` 去掉 allowedRoots 白名单；`2f9ca3d` 简化加入弹窗；c57245a 门禁页「复制命令，让 AI agent 加入」 | 每个安装/加入路径都必须 ≤1 个手动步骤；界面上不出现路径白名单、协议细节等工程概念 |
| P2 | **性能好 / 低功耗** | README agent-node「低功耗 battery-friendly」「离线指数退避 3s→10s→30s→60s→300s」；`9ba8c2f` 跨平台低功耗 Agent | 空闲时不产生无谓请求（对照 `cdce3f5`：离线设备一个请求都不该发）；心跳 personal 60s / lan 15s（server/config.json） |
| P3 | **UI 即描述，反文字堆砌** | REQUIREMENTS §1 用户原始要求 2「UI/UX 本身能表达的就不要文字」；RUBRIC A1/A2；`2978b68` 弹窗高度 300px→199px 靠删重复文案；copy-map 记录 39 组重复文案 | 同屏不重复表达同一信息；无超过 2 句的解释性文字；裸「确定」按钮为 0（R2 已清零，防回归） |
| P4 | **设备即身份 / 去账号化** | README「去账号化（电脑即用户）」；`fb208db`「彻底去账号化」；`7fbe57e` 一机一身份；grant 设计 §0 不变量 1「身份不重造」 | 已移除路由 `/api/auth/login|register|...` 必须 404；残留 `users`/`admin` 旧配置字段被忽略不报错 |
| P5 | **身份稳定不变量** | README「仪器身份稳定」整节；`851e2d1` 指纹持久化；`5c3066a` 卸载保留身份；identity-stability-test 34 项 | 同机重装/换账号/换目录 → 同一 deviceId；已知 deviceId+错 token 一律 E_AUTH；在线记录不被指纹顶号；弱指纹不自动合并 |
| P6 | **危险操作必须留给人** | token 设计 §3「审批类操作留给人」；grant 设计 G10「agent 不能自批 → E_SELF_APPROVE」；token 审批流签出的 scopes 永不含 admin | agent/凭证调用审批类接口必 403；自批两层闸门（路由 403 + E_SELF_APPROVE）都要挡 |
| P7 | **presence 铁律：别人只能替你关，不能替你开** | README 接单状态节；grant 设计 §0 不变量 2；token 设计 §5 | admin 替设备开 available 必 403；本机自开成功；全信任模式也「不会越过目标机的允许远程」（`7e7cc31`） |
| P8 | **fail-closed** | grant 设计 §0 不变量 3「任何判定异常一律判无授权 403」 | 配置缺字段/时间戳非法时走拒绝路径而非放行 |
| P9 | **数据资产边界红线** | README「work 通道历史只落本机磁盘 cache/work/ 与 localStorage，没有任何接口把它推到 personal 服务端」 | `--offline` 只读本机缓存绝不上传；跨网缓存按 origin 分键（`d01c87a`） |
| P10 | **不泄露未加入的网 / 私密地址** | `d01c87a` 整个 commit：cloudOrigin 不再下发、入口只认本机 agent /identity 自报 | `/api/server/info`、`/api/auth/me` 不含 cloudOrigin；未加入他网的机器上看不到他网入口（guest-entry-check 断言） |
| P11 | **离线诚实** | RUBRIC G7；`5492258` 消息状态机；README「离线设备消息要诚实标注已排队」 | 离线设备发送显示排队而非成功；列目录不发必败请求（`cdce3f5`） |
| P12 | **命令视觉隔离 + 不可撤回** | RUBRIC G3/G4；`1776c19` exec 分级确认；`7e7cc31` 高危清单确认一次、全信任可关 | exec 消息卡片样式与文件/文本气泡可区分；执行中/已执行无撤回按钮；高危命令有红徽章 |
| P13 | **审批 UX 收敛** | `157e67b` 管理员入口收成一个；`edf48ae` 非管理员看不到审批；c57245a 审批去掉 6 位确认码（API code6 字段保留兼容） | 非管理员会话无审批 UI；pair 审批人界面无确认码输入；`action:"deny"` 已修正为 approve/reject（c57245a 修的 bug，防回归） |
| P14 | **术语统一** | `8e5aba0`「主人→管理员」；copy-map 39 组重复映射；`ea85adb` 菜单归位 | 同屏不出现同概念两种称呼（设备网/Profile/云端）；错误文案三段式（动作+原因+下一步） |
| P15 | **兼容性纪律** | `d35e05c` identityStore 新旧路径双兼容；README「保持不变项」表（~/.locallink、localStorage 键、API 路径）；grant 设计「必须给默认值，旧 config.json 不写也能跑」 | 旧格式 config.json / 旧 localStorage（locallink_envs 迁移）不破坏升级 |
| P16 | **测试即资产** | tests/ 目录 17 个专项测试；README「v2 验收」一节列全量套件 | 本次审计所有回归以现有套件全绿为基线 |

## §3 功能模块清单

| 模块 | 一句话职责 | 关键不变量 | 主要文件 |
|---|---|---|---|
| 中心服务（lan 模式） | HTTPS/WSS 双面网关、认证限流、流式暂存、安装包生成、审计 | 缺省 serverMode 视为 lan，行为 100% 兼容（README） | `server/src/server.js`（3452 行，70+ 路由）、`auth.js`、`transferManager.js` |
| 中心服务（personal 模式） | 主口令 scrypt 登录、6 位码配对审批、手机扫码、合体安装、WoL | 匿名访客彻底关闭；主口令错 5 次锁 15 分钟；手机协议层禁 exec | 同上 + `pairing.js`、`pairPackager.js`、`agentNodePackager.js` |
| Web 工作台 | 零构建三栏：设备栏/聊天+列表双视图/右侧抽屉 | 本机自证即管理员；SSE 实时；移动端四档断点 + 44px 触控 | `web/app.js`、`v2.js`、`components/*` |
| Windows Agent | .NET 4.7.2/4.8 零 NuGet 依赖被控端 | 脚本落盘执行不拼命令行；超时杀整棵进程树；workDir 白名单 | `agent/src/*.cs` |
| 跨平台 Agent | macOS/Linux Node≥22 低功耗被控端 | 多 Profile 数据隔离（inbox/logs 按网分目录）；exec 512KB 截断 | `agent-node/src/*` |
| CLI（ll.mjs v2.2） | 零依赖多环境 CLI，Web 能点的它都有 | 不用 NODE_TLS_REJECT_UNAUTHORIZED=0：preflight 指纹 + secureConnect 复核 | `skills/locallink/scripts/ll.mjs`（3339 行） |
| 凭证审批流 | 任何设备可申请 AI/CLI 凭证，主人批一次签发 | 明文只交付一次；永不含 admin；到期/吊销实时判不靠定时任务 | `server/src/tokenRequests.js`、`web/components/installGuide.js` |
| 设备授权（grant） | 操作他人设备需 N 天授权，可吊销 | 三层模型：身份/权限/授权；判定顺序 本机→管理员→grant→403 | `server/src/grants.js`、`web`（三态胶囊、审批面板） |
| 部署 | 三场景统一入口免 sudo 幂等 | 不触碰真实配置/证书 | `deploy/*.sh`、`anydoor.sh` |
| 演示环境 | 脱离内网跑通全链路 | 全部产物落 tmp/mock/ 不污染仓库 | `scripts/run-mock.mjs`、`seed-mock.mjs`、`dev-identity.mjs` |

## §4 历史反复出现的错误模式（根因分类）

| # | 错误模式 | 证据 commit | 教训 |
|---|---|---|---|
| E1 | **离线/缓存设备发起必败请求** | `cdce3f5`（列目录必弹 503）、`6741c60`（访客隔离区空名录硬拉 400） | 前端要先判状态再发请求；离线是正常状态不是错误 |
| E2 | **快照字段不随事件更新** | `9dd2057`（改名后顶栏/菜单读登录时快照不同步）、`4aca8a7`（设置菜单头像停在旧值） | 凡「登录时快照」都有失同步风险，改字段必须有统一入口（applyDeviceLabel） |
| E3 | **前后端权限口径不一致** | `a2ecf8d`（isApprover 过严出现必须输口令死结）、`edf48ae`、`157e67b`、`c2861bf`（个人模式设备=admin 与 isOwnerSession 对齐） | 前端显隐判定必须与服务端 isOwnerSession 同源 |
| E4 | **身份丢失/重建** | `851e2d1`、`5c3066a`（卸载误删用户文件）、`e7970bc`（exe 404 中断安装）、`d35e05c`（pairPackager 漏 identityStore.js 致启动 ERR_MODULE_NOT_FOUND） | 卸载 ≠ 删设备；打包文件清单必须与启动依赖对账 |
| E5 | **开发机路径/旧命名泄漏** | `e7970bc`（目录写死开发机路径）、`8561c26`（CI 找旧 exe 名） | 用户可见处禁止绝对路径/旧名残留 |
| E6 | **私密信息过度暴露** | `d01c87a`（从未加入的机器展示「去我的云端」跳真实域名） | 服务端不下发与访问者无关的地址；入口只认本机自证 |
| E7 | **旧会话权限不随策略升级** | `b5940de`（旧 Cookie 刷多少次都不是管理员）、`55d4c8d`（取消后不再自动升回） | 会话 scope 是登录时签进 Cookie 的；策略变更要考虑存量会话 |
| E8 | **跨平台差异** | `6741c60`（Windows 路径传给 Linux 400）、`953716e`（SSH known_hosts 只有 IP）、`b191874`（zip 1980-00-00 时间戳 Server 2025 解压失败）、GBK/UTF-8 编码 | 每条链路至少双平台推演一次 |
| E9 | **API 语义前后不一致** | c57245a（pair deny 直传 action:"deny"，服务端只认 approve/reject，永远被拒） | 参数枚举必须对照服务端校验；负向用例要真的断言「拒绝原因正确」 |
| E10 | **文案分裂** | copy-map 39 组 95+ 处硬编码；`de85fb4` 三段式错误；`8e5aba0` 术语统一 | 文案集中化（R7 已做 COPY 常量），新功能文案必须入表 |
| E11 | **静态资源缓存** | `38505a1`（零构建无 hash 文件名，改了浏览器用旧的，加 no-cache） | 发布后 UI 不更新先怀疑缓存 |

## §5 已知待用户决策事项（不阻塞，记默认方案）

| 事项 | 默认方案 | 出处 |
|---|---|---|
| exec 确认严格度 | 每次确认（`7e7cc31` 已实现分级：普通零弹窗/高危一次/全信任可关，PROGRESS 仍标记 ⏳ 用户未拍板） | `docs/polish/PROGRESS.md` 待用户决策表 |
| `polish/product-audit` 分支合并时机 | 未合并（master 停在 8b0920f 之前的上游点） | 同上 |
| 私聊会话视图 | Deferred，默认群聊（用户已明确） | REQUIREMENTS §5 |
| Windows 侧 LocalLink→AnyDoor 改名与 %ProgramData% 迁移 | 已登记待升级窗口 | `docs/design/pending-rename-windows-to-anydoor.md` |
| grant 设计 P5（授权界面打磨） | 可选未做 | grant 设计文档状态行 |
| CI 补 pair-join-test | OAuth token 无 workflow scope 推不上 | 本目录 `pending-ci-workflow.patch` |

## §6 对本次审计的补测提示（最易回归的 12 条）

1. **离线设备点击/发消息/列目录**：不得发必败请求、不得弹 503，显示排队/缓存快照（E1，`cdce3f5`）。
2. **切设备时 browsePath/搜索/文件列表清空**：Windows 路径不得传给 Linux 设备（`6741c60`）。
3. **改名/换头像后全站同步**：顶栏胶囊、⚙️ 菜单、参与者、拖拽提示（E2，`9dd2057`/`4aca8a7`）。
4. **pair 审批 action 只认 approve/reject**：传 deny 必须被正确拒绝（E9，c57245a 修复点）。
5. **重装保身份**：uninstall 保留记录、self-enroll 复用 deviceId、token 轮换（`5c3066a`，reinstall-identity-test 14 项）。
6. **presence 铁律**：admin 替开必 403，本机自开成功；全信任不越过目标机（P7）。
7. **自批/审批类 403**：凭证申请自批两层闸门；token/grant 审批接口对 bearer 一律非 owner（P6）。
8. **cloudOrigin 不得从 /api/server/info、/api/auth/me 下发**；未加入他网时入口整块隐藏（P10，`d01c87a`）。
9. **旧会话升级/降级**：device 会话缺 admin 静默重签（`b5940de`）；取消管理员后 boot 不自动升回（`55d4c8d`）。
10. **`--offline` 与缓存快照只读**：不发任何网络请求（P9/P11）。
11. **CLI 证书固定**：preflight 指纹比对 + 每请求 secureConnect 复核；指纹不匹配必须失败（README ll.mjs 节）。
12. **静态资源 no-cache**（E11，`38505a1`）与版本徽标 versionInfo 下发（`7e7cc31`）。

---
*考古方法：`git log -200 --pretty=format:"%h %s%n%b"` 全量阅读 + 文档交叉引用；未发现无证据可写的论断。*
