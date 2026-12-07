# 文案重复映射表（R2 打磨 · 只读调研）

> 扫描范围：`web/app.js`、`web/v2.js`、`web/index.html`、`web/components/*.js`（dropZone / execCard / fileCard / installGuide / ui）
> 收录标准：同一用户可见文案或近义表达 **≥2 处硬编码**。不含注释与 console 日志。
> 归类：错误 / 空态 / 按钮 / 提示 / 状态词 / 模式（重复类型）。

## 一、重复映射总表

| # | 文案原句（代表句 / 变体） | 出现位置（文件:行） | 建议归一常量名 | 建议归类 |
|---|---|---|---|---|
| 1 | `复制失败` / `复制失败，请手动选中复制` / `复制失败，请手动选择命令文本` | `web/app.js:225`、`web/app.js:1551`、`web/v2.js:458`、`web/components/execCard.js:79`、`web/components/execCard.js:85`、`web/components/installGuide.js:74`、`web/components/installGuide.js:111`、`web/components/ui.js:104` | `COPY.COPY_FAILED`（+`COPY_FAILED_MANUAL_HINT`） | 错误 |
| 2 | `已复制` / `命令已复制` / `输出已复制` / `安装命令已复制` / `已复制，去终端粘贴` / `已复制 SSH 认证命令，粘到终端回车即可` / `已复制 N 个路径` / `已复制敲门网址，发给新电脑浏览器打开即可` | `web/app.js:1551`、`web/components/ui.js:104`、`web/components/execCard.js:79`、`web/components/execCard.js:85`、`web/components/installGuide.js:74`、`web/v2.js:454`、`web/app.js:225`、`web/app.js:1965`、`web/v2.js:1007` | `COPY.COPY_OK`（成功前缀统一） | 提示 |
| 3 | `请先在左侧选择设备` / `请先选择设备`（含表格空态 `请先在左侧选择设备`） | `web/app.js:492`、`web/app.js:1228`、`web/app.js:1574`、`web/app.js:1621`、`web/app.js:1650`（reject Error）、`web/app.js:1673`、`web/app.js:1741` | `COPY.SELECT_DEVICE_FIRST` | 错误 / 空态 |
| 4 | `当前是缓存快照，发送不了：切回实时后重试`（两处逐字相同） | `web/app.js:1231`、`web/app.js:1577` | `COPY.READONLY_SNAPSHOT` | 错误 |
| 5 | `这台设备是「免打扰」状态，收不到你发的内容；要发的话，需在它自己的页面上切到「仅接收」`（warn 与 toast 近义重复；composer hint 也有第三版） | `web/app.js:1304`、`web/app.js:1581`、`web/app.js:1312`（composer-hint 变体） | `COPY.PAUSED_CANNOT_RECEIVE` | 错误 / 提示 |
| 6 | `生成中…` | `web/app.js:175`、`web/app.js:2549`、`web/components/installGuide.js:167` | `COPY.GENERATING` | 提示 |
| 7 | `已删除` | `web/app.js:1468`、`web/components/installGuide.js:149` | `COPY.DELETED` | 提示 |
| 8 | `还没有设备` | `web/app.js:857`、`web/index.html:122` | `COPY.EMPTY_DEVICES` | 空态 |
| 9 | `➕ 添加设备` | `web/app.js:858`、`web/index.html:127` | `COPY.BTN_ADD_DEVICE` | 按钮 |
| 10 | `暂无传输记录`（两处逐字相同） | `web/app.js:1773`、`web/app.js:1863` | `COPY.EMPTY_TRANSFERS` | 空态 |
| 11 | `还没有X` 句式：`还没有往来记录` / `还没有待发送的文件…` / `还没有执行过命令` / `还没有发放过 Token` | `web/app.js:1436`、`web/app.js:1191`、`web/app.js:1810`、`web/components/installGuide.js:134` | `COPY.emptyX(title)`（工厂） | 空态 |
| 12 | `暂无X` 句式：`暂无命令记录` / `暂无待审批的新设备。有新设备敲门时会实时出现在这里。` | `web/app.js:1845`、`web/v2.js:943` | `COPY.emptyX(title)`（工厂） | 空态 |
| 13 | 状态词 `失败` | `web/app.js:1779`、`web/app.js:1827`、`web/components/fileCard.js:10`、`web/components/fileCard.js:28`、`web/components/execCard.js:32` | `STATUS.FAILED` | 状态词 |
| 14 | 状态词 `运行中` | `web/components/execCard.js:30`、`web/app.js:1827` | `STATUS.RUNNING` | 状态词 |
| 15 | 状态词 `在线` / `离线` | `web/app.js:1028`（两词）、`web/app.js:912`（离线）、`web/app.js:1022`（📱 在线） | `STATUS.ONLINE` / `STATUS.OFFLINE` | 状态词 |
| 16 | 按钮 `保存` | `web/app.js:1797`、`web/components/fileCard.js:271` | `COPY.BTN_SAVE` | 按钮 |
| 17 | `保存到本机` / `可保存到本机查看` / `预览暂不可用，可保存到本机查看` | `web/components/fileCard.js:64`、`:68`、`:128`、`:164`、`:212` | `COPY.BTN_SAVE_LOCAL` | 按钮 / 提示 |
| 18 | 悬停 `删除这条消息` | `web/app.js:1554`、`web/components/fileCard.js:136` | `COPY.TITLE_DELETE_MSG` | 提示 |
| 19 | `删除这条命令记录`（悬停）与确认弹窗 `删除这条命令记录？` | `web/components/execCard.js:107`、`web/app.js:1496` | `COPY.TITLE_DELETE_EXEC` | 提示 / 确认 |
| 20 | `复制命令`（title 与按钮文案各一处） | `web/components/execCard.js:76`、`web/components/installGuide.js:49` | `COPY.BTN_COPY_CMD` | 按钮 |
| 21 | `已开始下载，完成后在「传输记录」保存` / `已开始下载 N 个文件，完成后在「传输记录」保存` | `web/app.js:2069`、`web/app.js:1985` | `COPY.DOWNLOAD_STARTED` | 提示 |
| 22 | `申请加入` | `web/v2.js:184`、`web/v2.js:281`、`web/v2.js:298`、`web/v2.js:312`、`web/v2.js:342`、`web/v2.js:1013`（文案引用） | `COPY.BTN_REQUEST_JOIN` | 按钮 |
| 23 | `验证并激活` | `web/v2.js:223`、`web/v2.js:393` | `COPY.BTN_CLAIM` | 按钮 |
| 24 | `进入设备网` | `web/v2.js:432`、`web/v2.js:493` | `COPY.BTN_ENTER_NET` | 按钮 |
| 25 | `❌ 拒绝` | `web/v2.js:914`、`web/v2.js:953` | `COPY.BTN_REJECT` | 按钮 |
| 26 | `✅ 同意加入` | `web/v2.js:915`、`web/v2.js:954` | `COPY.BTN_APPROVE` | 按钮 |
| 27 | 审批结果 toast：`已同意「X」加入…` / `已拒绝「X」`（v2）与 `已接受 X（移入收件箱）` / `已拒绝并删除 X`（app.js 收件箱）近义并存 | `web/v2.js:929`、`web/app.js:2161` | `COPY.APPROVE_OK` / `COPY.REJECT_OK` | 提示 |
| 28 | `📴 缓存快照` | `web/app.js:1019`、`web/v2.js:1098` | `COPY.BADGE_SNAPSHOT` | 状态词 |
| 29 | `上传失败 HTTP …` / `上传失败（网络错误）` | `web/app.js:1664`、`web/app.js:1666` | `COPY.UPLOAD_FAILED` | 错误 |
| 30 | 按钮 `发送`（含 `发送 N 个文件`） | `web/index.html:181`、`web/index.html:190`、`web/app.js:1213`、`web/app.js:1325` | `COPY.BTN_SEND` | 按钮 |
| 31 | `重试`（按钮）及近义文案 `…后重试` / `可重试` / `点下面重试即可` / `暂时关闭实时防护后重试` | `web/app.js:1420`（按钮）、`web/app.js:1245`、`web/app.js:1310`、`web/v2.js:483`、`web/v2.js:583` | `COPY.BTN_RETRY` | 按钮 / 提示 |
| 32 | `加载中…` / `加载预览…` / `图片 · 滚动到此处自动加载` | `web/app.js:2104`、`web/components/fileCard.js:118`、`web/components/fileCard.js:49` | `COPY.LOADING` / `COPY.LOADING_PREVIEW` | 提示 |
| 33 | `预览暂不可用，可保存到本机查看` / `预览不可用（可保存到本机查看）` | `web/components/fileCard.js:68`、`web/components/fileCard.js:164` | `COPY.PREVIEW_UNAVAILABLE` | 提示 |
| 34 | 拖拽提示：`拖入文件可上传到当前目录` / `这个目录是空的（可直接把文件拖进来上传）` | `web/app.js:2005`、`web/app.js:2018` | `COPY.DRAG_TO_UPLOAD` | 空态 / 提示 |
| 35 | `一键复制安装命令` | `web/v2.js:450`、`web/v2.js:456` | `COPY.BTN_COPY_INSTALL` | 按钮 |
| 36 | `🧹 释放空闲暂存`（按钮）与 `已释放空闲暂存`（toast）近义对 | `web/index.html:393`、`web/app.js:2445` | `COPY.PURGE_STAGING` | 按钮 / 提示 |
| 37 | `已上线` 系：`X 已上线` / `本机已上线，正在切换为设备身份…` / `唤醒成功，设备已上线` / `✅ 本机组件已上线…` | `web/app.js:641`、`web/app.js:724`、`web/v2.js:1132`、`web/app.js:2524` | `COPY.DEVICE_ONLINE` | 提示 |
| 38 | 设备列表空态近义对：`还没有设备`（app.js 侧栏空态）与 `设备列表为空：让要接入的电脑打开这个网页，或把一键安装包发给它`（toast）；另与 `index.html:123` 静态空态并存 | `web/app.js:857`、`web/app.js:866`、`web/index.html:122-127` | `COPY.EMPTY_DEVICES`（含 CTA/说明子文案） | 空态 |
| 39 | `一台都没删成` 之外的模式级注意项：`toast(err.message, 'error')` 透传模式 **28 处**（非字面文案，但建议统一错误兜底包装） | `web/app.js`（24 处，如 242/499/522/800/1153/1472/1610/1636/1896/2071/2166/2364/2418/2442/2449/2592/2631/2650/2663/2695/2615 等）、`web/v2.js:932` | 建议封装 `showErr(err)`（非文案常量） | 错误 |

## 二、补充说明

- **HTML 与 JS 双源**：`index.html` 静态文案（`还没有设备`、`发送`、`释放空闲暂存`）与 `app.js` 动态渲染的同类文案是两套来源，归一时需要同时覆盖，否则只改 JS 会出现前后不一致。
- **v2.js 自带 fallback**：`v2.js:38-50` 在登录前有独立的 fallbackToast / fallbackApi，导致 toast 文案在 v2 与 app 两层重复定义（如复制成功/失败），是复制类文案分裂的主因。
- **状态词分散**：`失败/运行中/成功/已取消` 等短状态词在 `execCard.js`、`fileCard.js`、`app.js` 三处各自硬编码，建议集中为 `STATUS.*` 常量表（`PRESENCE_NAMES` 已是现成的良好范例，见 `web/app.js:1122`）。
- **近义空态句式不统一**：同一产品内混用 `还没有X` 与 `暂无X` 两种空态开头，建议统一句式并工厂化（`ui.js` 已有 `emptyState()` 原子组件可复用，见 `web/components/ui.js:141-143`）。

## 三、统计

- 条目总数：**39 组**（含 1 条错误透传模式建议），覆盖约 **95+ 处**硬编码点。
- 文件分布：`web/app.js` 占比最高（约 60%），其次 `web/v2.js` 与 `web/components/fileCard.js`。

### Top 5 重复项（按出现次数）

1. `复制失败` 及变体 — **8 处**（app.js×2、v2.js×1、execCard×2、installGuide×2、ui×1）
2. `已复制…` 及变体 — **9 处**（app.js×3、v2.js×2、execCard×2、installGuide×1、ui×1）
3. `请先(在左侧)选择设备` — **7 处**（全部在 app.js）
4. `保存到本机` 系 — **5 处**（全部在 fileCard.js）
5. `申请加入` — **6 处**（全部在 v2.js）／并列：`失败` 状态词 **5 处**（app.js×2、fileCard×2、execCard×1）
