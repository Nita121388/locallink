# R01 · UX 组评审原始清单

> 来源：reviewer 子代理（run 09a1b49d）· 2026-12-07

## Review

**已核对（无问题的部分）**
- 三类消息在时间线上可区分（G4 基础达标）：文本＝蓝/白气泡 `.bubble.out/.in`；文件＝白卡 `.file-card` + ⬆/⬇ + 进度条；命令＝左侧 3px 状态色条 + 等宽摘要 + `PS/CMD` 胶囊 + 运行/成功/失败/超时四态（`web/style.css:399-404,423-427,446-455`，`web/app.js:1399-1445`）。
- 命令回撤纪律（G3 主体）达标：exec 卡没有「撤回」，删除命令记录带确认（`web/app.js:1419`），状态文案诚实（运行中/超时/已强杀）。
- 对离线桌面设备发文本不会假装成功：服务端 503 拒收 + toast（`server/src/deviceHub.js:594`，`web/app.js:1517`）。
- SSE 断开已有基础反馈（顶栏 pill「重连中…」，`web/app.js:724`），重连后 `init` 会重拉数据。
- Esc 已覆盖设置菜单 / SSH 认证（`web/app.js:470`）与接入新设备弹窗（`web/v2.js:1383`）。

**问题清单**（本轮无 P0）

| # | 位置(文件:行/元素id/选择器) | Rubric编号 | 优先级 | 现状描述 | 建议改法 |
|---|---|---|---|---|---|
| 1 | web/app.js:1218,1225,1230（`renderComposerMode` 中 `canExec` / `$('mode-switch')`） | B1 | P1 | 输入区分段控件的显示条件写成了 `canExec`：`btn.classList.toggle('hidden', !canExec)` 把「💬 文本 / 📎 文件」两个 Tab 也一起隐藏，`wrap` 再整条隐藏。`canExec = !isGuest && !isMobileDev && devOnline && presence==='available'`，所以常规「🛡️ 可收发」设备与所有访客都看不到该控件（`docs/polish/screenshots/R00/baseline/main-chat.png` 输入区只有「📎 添加文件」一个 chip，可佐证）。 | 只对 PS/CMD 做条件隐藏：`const execOnly = v === 'powershell' \|\| v === 'cmd'; btn.classList.toggle('hidden', execOnly && !canExec);`，`wrap` 的隐藏只依据「没有任何可见按钮」。 |
| 2 | web/app.js:1180-1186、2622-2627、1194（`addPendingFiles` / `handleIncomingFiles` / `sendPendingFiles`） | B1 | P1 | 因 #1 导致 `execMode` 长期为 `text`，`handleIncomingFiles` 一律走 `sendFiles` **立即上传**：`📎 添加文件`、拖拽、Ctrl+V 选完就发，用户无法复核/移除；整套「待发列表 + 发送 N 个文件」UI（`#composer-file-zone`、`#btn-send-files`）实际不可达（死流程）。另外 `sendPendingFiles` 先把 `store.state.pendingFiles = []` 再上传，失败时选择丢失，只能重选。 | `handleIncomingFiles` 默认 `addPendingFiles`（只拖拽到文件列表区才立即上传）；`btn-composer-file` 选择后必进待发列表；发送失败的空项不预清空，失败行标红并保留「重试」。 |
| 3 | web/app.js:1490-1520（`sendComposer`）、2609-2612（`#composer-text` keydown）、1242（`#btn-composer-send.disabled`） | B2 | P1 | 禁用态只做在按钮上：离线只读环境（`v2.js` `setEnv` → `store.state.readonly`）时按钮 disabled、hint 写「📴 …只能看历史；切回实时环境后才能发送」，但按 **Enter 仍走 `sendComposer` 发请求**，得到后端错误（如「设备不存在 / 设备当前离线」）；对方「仅发送」（`blockedByPaused`）同样能用 Enter 绕过。 | `sendComposer` 首行统一守卫：`if (store.state.readonly) return toast('离线只读环境不能发送','error'); if (blockedByPaused) return toast('对方当前为「仅发送」，收不了内容','error');`，并把禁用原因显示在 `#composer-hint`（而非只改按钮）。 |
| 4 | web/app.js:1503-1510、1525-1539（`sendComposer` exec 分支 / `runExec`） | B2 | P1 | `runExec` 内部 catch 掉异常只 toast，`sendComposer` 拿到正常返回后仍执行 `$('composer-text').value = ''`。结果是**执行失败（503/超时/网络错误）时用户刚输入的命令被清空**，无法就地重试，只能凭记忆重打。 | `runExec` 返回 `true/false` 或直接抛出；`sendComposer` 只在成功时清空输入框，失败时保留文本并在输入框上方显示一行错误（含「重试」）。 |
| 5 | web/components/execCard.js:30-35（`shouldOpen`）、90（`exec-body` 初始 hidden 判断）、108-116（stdout/stderr 渲染） | G6 | P1 | `shouldOpen` 对 `failed`/`timeout` 恒为 `true`，失败/超时的命令卡**默认展开完整 stdout/stderr**；错误输出往往正是含 token、内网路径、命令行密码的部分。只有 `done` 才折叠，与 G6「命令输出默认折叠/脱敏」相反。 | 输出一律默认折叠，头部改为「输出 N 行 · ▸ 展开」；若坚持失败默认展开，至少对命中 `token\|passw\|secret\|api[_-]?key` 的行打码 + 「显示原文」二次点击。 |
| 6 | web/components/execCard.js:65-73（`rerun` 按钮）、103（运行态文案）；web/app.js:1729-1732（命令历史行「重跑」） | G3 | P1 | `status === 'running'` 时依然渲染可点的「↻ 重跑」，运行态正文还主动写「长脚本可点右上 ↻ 重跑或等待超时」；命令历史表里每一行（含 `running`）都挂「重跑」。等于在同一条命令执行期间鼓励再发一次，可能并发重复执行高危命令。 | 运行中不渲染 `rerun`（或 `disabled` + `title="执行中，不可重跑"`）；删除 103 行引导文案，改为「执行中…（等待结果或超时）」；表格行按 `m.status === 'running'` 禁用。 |
| 7 | web/app.js:1633（命令历史 desc 文案）、1729-1735（`rerun.onclick → runExec`） | G4 | P1 | 「命令历史」Tab 描述是「在这台设备上执行过的命令，可一键重跑」，行内 `act-btn` 一点即调 `runExec` **没有任何确认**，也不回显发起人/时间；表格是最容易误点的位置，误点等于在被控机上再执行一遍（可能是 `rm`/格式化类）。 | 表格「重跑」先确认：回显命令首行 + 原发起人 + 时间（与 REQUIREMENTS §5「exec 单次确认 vs 可信设备免确认」一并拍板；拍板前先保底加 `window.confirm`）。 |
| 8 | web/app.js:989（`#cur-device-badge`）与 1443-1480（text 气泡渲染）；server/src/server.js:1612-1630（`mobileStaged`、`status:'done'`） | G7 | P1 | 给离线手机发文本，服务端写 `status:'done'` + `data.mobileStaged:true`，而气泡渲染与该字段无关：聊天记录里这条和「已送达」完全一致。唯一的诚实标注是会话头部 badge「📱 待机 · 消息已暂存」（切走设备、手机上线后即消失），历史不可回溯。文件消息同样无「已排队/待接收」标记。 | text/file 气泡底部加投递状态：`mobileStaged` →「🕘 已暂存，待手机打开查看」；`status!=='done'` 的其它中间态用灰色时钟；桌面离线被拒收时把「设备当前离线」改成输入区下方内联说明「对方离线，消息未送出（等它上线再发）」。 |
| 9 | web/app.js:1235-1241（hint 分支）、1242（发送按钮 disabled 条件） | G7 | P2 | 桌面设备离线时输入区完全可用、hint 仍是「Enter 发送 · Shift+Enter 换行 …」，只有点发送后才收到 toast「设备当前离线」。用户在输入前无从得知这条一定发不出去，白白打一段字。 | `dev && !dev.online && dev.deviceKind !== 'mobile'` 时在 `#cmd-warn` 位置显示「⚠️ 这台设备离线，现在发送会被拒收」，并让 hint 替换成该文案（与 #8 的排队语义二选一，不要两套）。 |
| 10 | web/app.js:1471-1476（文本气泡 `🗑` → `deleteMessageRecord`） | B3 | P2 | 同一列表里三种删除的保护不一致：命令消息 `window.confirm('删除这条命令记录？')`（1419）、文件消息走确认弹窗（`openFileDeleteModal`），而**文本消息一点即删**、不可恢复。 | 文本删除统一到确认弹窗（或 `window.confirm`），或删除后给 3 秒「撤销」toast；三种消息共用同一个 `confirmDelete(kind)`。 |
| 11 | web/app.js:2042-2044（`reject.onclick`）、2050-2067（`guestFileAction`） | B3 | P2 | 访客隔离区「拒绝」按钮文案是「拒绝」，实际 `action:'reject'` 会**同时删除文件**（server/src/server.js:962 `deleteOnly`），toast 才说「已拒绝并删除 xxx」。按钮文案与真实后果不符，且没有确认。 | 按钮改「拒绝并删除」（危险色）；点击弹确认列出文件名 + 大小；想保留「拒绝但留档」就拆成两步。 |
| 12 | web/app.js:588-596（`loadMessages` catch）、1360-1372（`renderTimeline` 空状态） | B5 | P1 | 历史消息拉取失败（断网 / 5xx / 会话失效）只 `console.warn('加载消息失败')`，时间线随后落到空状态「还没有往来记录 / 发一条文本，或把文件拖进来…」。用户会把「加载失败」读成「没有记录」，是最典型的弱网误判。 | `loadMessages` catch 里记录 `store.state.loadError[deviceId]`；`renderTimeline` 优先渲染错误态：「记录加载失败 · [重试]」（重试按钮重新调 `loadMessages`），不要渲染空状态。 |
| 13 | web/app.js:601-724（`connectSse` / `es.onerror`）、index.html `#sse-status` | B5 | P2 | SSE 断开只把顶栏 pill 改成「重连中…」，不说明影响：此时发送/执行不会有任何本地回显（消息只靠 `device.message` 渲染，app.js:673-691），用户点发送后界面零变化；设备在线态也是旧值；恢复后无「已重新连接，数据已刷新」提示。 | 顶栏 pill 之外，在工作区顶部加常驻细条：「实时连接已断开，正在重连；期间收到的状态可能过期」；`es.onerror` 时置 `store.state.sseStale = true`，发送前若 stale 就在 hint 里提示；重连成功给一次 info toast。 |
| 14 | web/app.js:1490-1523（`sendComposer` 文本分支） | B2 | P2 | 文本发送成功后没有本地乐观回显，完全等 SSE `device.message`；SSE 断开（#13）时用户既无「发送中」气泡也无结果提示，只能反复点发送。 | 发送时先本地插入 pending 气泡（「发送中…」灰色），SSE 回传同 `msgId` 后替换；失败则把 pending 气泡标红 +「重试」。 |
| 15 | web/app.js:836-895（`renderDevices` 中 `device-item` 为 `div` + `onclick`） | B6 | P2 | 左栏设备行是纯 `div` + `onclick`，无 `role="button"`/`tabindex`/`Enter` 处理，键盘用户无法切换设备；`.exec-card` 头部虽也是 div，但内部有 button 兜底，设备行没有等价入口。 | 设备行加 `tabindex="0"`、`role="button"`、`aria-selected`，`keydown` 处理 `Enter`/`Space` → `selectDevice`；补 `.device-item:focus-visible` 焦点环。 |
| 16 | web/index.html `#file-delete-overlay` / `#device-storage-overlay` / `#server-storage-overlay` / `#enable-receive-overlay`；web/app.js:470-477 | B6 | P2 | Esc 只关闭设置菜单、SSH 认证弹窗和 v2 接入新设备弹窗。上面 4 个弹窗（含**删除确认**、**移除本机组件前的引导**）只能点 ✕ 或遮罩关闭，键盘用户必须 Tab 找按钮；弹窗打开时也不移动焦点。 | 抽 `bindEscClose(overlayId, onClose)` 统一给这 4 个 overlay 绑 Esc；打开时 `focus()` 首个可聚焦元素（删除弹窗聚焦「取消」），关闭时焦点还给触发按钮。 |
| 17 | web/components/fileCard.js:76-96（`openLightbox` 内 `document.onkeydown = …`） | B6 | P2 | 灯箱 Esc 用**覆盖式赋值** `document.onkeydown`，关闭时不移除，且与 `web/app.js:469` 的 `addEventListener('keydown')` 并存；将来任何别的 `onkeydown` 使用者都会被顶掉，每开一次就换一次引用。 | 改成 `document.addEventListener('keydown', onKey)` + close 时 `removeEventListener`（或复用 #16 的统一 Esc 管理器）。 |
| 18 | web/v2.js:145-170（门禁 `nameInput`）、215-230（`masterInput`） | B6 | P2 | 门禁页「设备名称」与「个人主口令」两个输入框都没有 Enter 提交：输入完必须用鼠标点「申请加入」/「验证并激活」。这是新设备第一屏，键盘流断在这里。 | 两个 input 加 `keydown`：`Enter && !ev.isComposing` → 对应按钮 `.click()`（需忽略中文输入法回车）。 |
| 19 | web/app.js:845（`renderDevices` 空状态） | B4 | P2 | 左栏空状态只有一个灰字 `还没有设备`，不说为什么、下一步做什么；而工作区 `#no-device-hint` 已有完整引导（index.html，「直接发文本、传文件即可；想让这台电脑收文件时…」），两处口径还不一致。 | 左栏空态改为「还没有设备 · 点『＋ 让这台电脑加入』，或让同事打开网址敲门」，并在本机未登记时直接内联一个 `🛡️ 让这台电脑加入` 按钮（复用 `#btn-guest-join` 行为）。 |
| 20 | web/app.js:1543-1570（`uploadFile` 的 XHR） | B2 | P2 | 上传阶段没有 `xhr.upload.onprogress`，进度只靠 SSE `transfer.update` 的两段状态；大文件（浏览器→服务端）期间聊天视图的 `file-card` 进度条停在 0%，看起来像卡住。 | 给 XHR 挂 `upload.addEventListener('progress', …)`，把 `loaded/total` 写进本地 pending file 卡；服务端暂存完成后再交给 SSE 的 `transfer.update` 接管（`renderFileCard` 的 `progressOf` 已支持 `bytesDone/bytesTotal`）。 |
| 21 | web/v2.js:136-146（门禁默认名 `pick(ADJ)+pick(NOUN)`）、web/app.js:880-886（`sameName` 兜底拼接主机名） | G2 | P2 | 新设备默认名是「打盹的刺猬 / 安静的柠檬」这类**人格化随机名**，产物是代码里不得不再拼一次「· 主机 xxx」才能认出是哪台机器（app.js:884 注释也写了「避免『一机两名』时认不出」）。设备界的微信里，设备名承担的是身份识别，不该是卖萌人格。 | 默认名用 `hostname`（拿不到时用 `Windows PC / Mac / Linux`），随机名保留为「🎲 换个好玩的名字」可选操作；设备行副标题去掉重复的「· 主机 xxx」。 |
| 22 | web/v2.js:1117（`'设备已经在线啦'`） | G2 | P2 | 唤醒结果提示「设备已经在线啦」是卖萌口吻，而同函数另外两条是中性陈述（「唤醒成功，设备已上线」/「已发送唤醒包，但设备还没上线…」），同一处三种语气。 | 统一为「设备已在线，无需唤醒」。 |

**本轮最值得做的 5 件事**
1. **修输入区 Tab 隐藏条件 + 让文件进待发列表**（#1 #2）：这是当前最实的体验缺陷——`📎 添加文件` 选完立即上传、无法复核，而「待发列表 / 发送 N 个文件」整套 UI 对普通设备与访客完全不可达。
2. **把守卫下沉到 `sendComposer`，失败保留输入**（#3 #4）：Enter 能绕过只读/仅发送禁用态；执行失败还把用户输入的命令清空，等于二次惩罚。
3. **exec 输出默认折叠 + 运行中禁止重跑**（#5 #6 #7）：G6/G3 的唯一硬伤集中在这里，改动小、风险低（默认折叠 + `status==='running'` 不渲染 rerun + 表格重跑加确认）。
4. **离线诚实化**（#8 #9）：手机暂存消息的 `mobileStaged` 必须在气泡上落成「已暂存，待手机打开查看」；桌面离线在输入前就内联预告，而不是发出去才 toast「设备当前离线」。
5. **弱网可见性**（#12 #13）：`loadMessages` 失败不能再伪装成「还没有往来记录」，SSE 断开要说明影响——这两点直接决定用户信不信这份「聊天记录＝审计链」。

**Merge verdict: OK with notes** —— 无 P0；P1 共 8 条，建议本轮内修掉 #1-#8（尤其 #1/#2/#4/#5/#6 是纯前端小改），P2 可排到 R02。
未执行任何命令（本次为只读评审，无 shell 权限）。建议 QA 在 mock 环境回归时按这 5 条路径手测：常规「可收发」设备选文件 → 只读环境按 Enter → 设备离线点执行 → 失败命令卡展开 → 手机离线看气泡；仓库现成脚本 `tests/browser-check.mjs`、`tests/personal-browser-check.mjs` 由 supervisor 执行验证。