# 设备路径浏览：位置起点 + 异步扫描

## 背景

网页文件浏览器只能从「收件箱」往下钻：没有盘符/主目录入口，没有路径直达，也没法回到收件箱以外的起点。
CLI `ll.mjs ls` 虽支持任意路径，但用户不知道该填什么。
另外 agent-node 的 `_fileList` 是同步扫描（`readdirSync` + 逐条 `statSync`），大目录会阻塞单线程事件循环，心跳/WSS/传输全部停顿。

调研结论见 `docs/design/2026-12-11-设备目录浏览提案-待讨论.md`：逐级懒加载零性能压力，全盘递归树是禁区。
本任务落地其最小形态，并扩展「异步扫描」。

## 目标

1. 调用方（网页/CLI）能列出被控设备的**浏览起点**（收件箱 / 主目录 / 桌面下载文档 / Windows 盘符 / macOS 卷），并从任意起点开始逐级浏览。
2. agent-node 目录扫描改为异步，大目录不再阻塞心跳与传输。
3. C# Agent 同步支持起点枚举，双端语义一致。

## 非目标

| 不做 | 原因 |
|---|---|
| 全盘递归树 / 整树索引 | Windows 系统盘 10 万～百万条目，性能禁区 |
| 白名单外浏览放开 | `allowedRoots` 是刻意安全边界 |
| 路径输入框（粘贴直达） | 界面从简，只做位置下拉；后续需要再加 |
| 后台扫描缓存库 | 超出最小形态 |

## 用户故事

1. 作为调用方，我在文件 Tab 点「📁 位置」，看到 C:\ / 主目录 / 收件箱等起点，点一个就开始浏览那块盘。
2. 作为调用方，我点「⬆ 上一级」能从深层目录逐级退回。
3. 作为设备主人，我的 `allowedRoots` 配了具体目录时，别人的位置列表里只有白名单内的根；配 `*` 才能看到全部盘符。
4. 作为用户，我浏览一个有几万文件的目录时，Agent 心跳不断、传输不卡。

## 功能需求

### FR-1 agent RPC `file.roots`

- 请求 `{}`，响应 `{ roots: [{ name, path }] }`，`path` 为空字符串表示收件箱（与 `file.list` 空 path 语义一致）。
- 候选 = allowedRoots 白名单条目 + 收件箱 + 主目录 + 桌面/下载/文档 + 盘符（Windows C:–Z:）/ `/` + `/Volumes/*`（Unix）。
- `allowedRoots: ["*"]` 时全量返回；否则只保留落在白名单内的候选（含白名单条目本身）。
- 结果缓存 60s；`/local/config` 改目录后缓存立即失效。
- agent-node 复用 `_listQuickLocalRoots()` 的候选生成逻辑；C# 用 `DriveInfo.GetDrives()` + `Environment.GetFolderPath`。
- 越权防护：不新增。`file.roots` 只是列名字，真正访问仍走 `file.list` 的 PathGuard。

### FR-2 agent-node `_fileList` 异步化

- `fs.promises.readdir(dir, { withFileTypes: true })` 一次拿名字+类型；glob 过滤后超过 limit 即 `truncated`，只对前 limit 条做 stat（分块并发，≤50/批）。
- 返回结构 `{ resolvedPath, entries, truncated }`、glob、limit（≤2000）语义不变。

### FR-3 服务端 `GET /api/devices/:deviceId/file-roots`

- `read` scope；闸门与 `/api/devices/:id/files` 完全一致（guest 403 / 设备存在 / Grant 校验 / 离线 503）。
- 旧版 agent 不认识 `file.roots` 回 `E_INTERNAL` 时，兜底返回 `[{ name: '收件箱', path: '' }]`，前端不报错。

### FR-4 网页文件 Tab

- 面包屑条左侧加「📁 位置 ▾」按钮：点击弹出锚定下拉（复用 `.picker-dir-item` 列表样式），列出 roots，点击即 `browse(path)` 并关闭。
- 加「⬆ 上一级」按钮：仅当前 `browsePath` 非空时显示；父路径计算兼容 `\` 与 `/`；已到盘符根时禁用。
- 越界/不存在路径：沿用现有错误 toast，不新增文案体系。
- roots 按 device 缓存 60s，切设备清空。

### FR-5 CLI `ll.mjs roots <dev>`

- 输出起点列表（名称 + 路径），`--json` 结构化。

## 验收标准

1. e2e：`/file-roots` 返回 `ok` 且包含收件箱；从非收件箱路径 `/files?path=` 列目录成功。
2. 网页：位置下拉可选任意返回的起点并跳转；⬆ 逐级返回；窄屏不破版。
3. agent-node：异步 `_fileList` 行为与原版一致（glob/limit/truncated）；扫描期间心跳不中断（e2e 心跳断言已覆盖）。
4. C#：`build.ps1` 编译通过；`file.roots` 返回盘符列表。
5. 旧版 agent（不回 `file.roots`）：网页位置下拉只显示收件箱，无报错。
