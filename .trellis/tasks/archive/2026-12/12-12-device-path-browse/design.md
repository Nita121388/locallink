# 设计：设备路径浏览

## 1. 分层与文件

| 层 | 文件 | 改动 |
|---|---|---|
| agent-node | `agent-node/src/agent.js` | 新增 `_fileRoots` + 缓存；`_fileList` 改 async；`/local/config` 改目录时清缓存 |
| C# agent | `agent/src/AgentCore.cs` | 新增 `file.roots` 分支 + `HandleFileRoots`；`agent/src/PathGuard.cs` 暴露白名单判定 |
| server | `server/src/server.js` | 新增 `GET /api/devices/:deviceId/file-roots` |
| web | `web/index.html`、`web/app.js`、`web/style.css` | 位置下拉 + ⬆ 上一级 |
| CLI | `skills/locallink/scripts/ll.mjs` | 新增 `roots` 子命令 |
| tests | `tests/e2e-test.mjs` | 新增 file-roots + 非收件箱浏览断言 |

## 2. 协议契约

```
RPC file.roots  (agent ⇐ server)
  req:  {}
  res:  { roots: [ { name: string, path: string } ] }   // path='' 表示收件箱
  err:  E_DENY / E_INTERNAL
```

- 只读、无副作用、无审计（与 `file.list` 一致）。
- 响应必须按 `name` 稳定排序：收件箱首位，然后白名单条目、主目录、桌面/下载/文档、盘符 ASCII 顺序。

## 3. agent-node 实现要点

### 3.1 `_fileRoots()`

```js
_fileRoots() {
  const now = Date.now();
  if (this._rootsCache && now - this._rootsCache.at < 60_000) return this._rootsCache.data;
  const inbox = this.pathGuard.inboxDir;
  const quick = this._listQuickLocalRoots();           // 现有：收件箱/home/桌面/下载/文档/盘符/卷
  const list = [];
  const seen = new Set();
  const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const allowed = (p) => this.pathGuard.unrestricted
    || this.pathGuard.roots.some((r) => p === r || p.startsWith(r + path.sep)) || p === inbox;
  const push = (name, p) => {
    if (!p) return;                 // '' 由收件箱占位
    if (!allowed(p)) return;
    if (seen.has(key(p))) return;
    seen.add(key(p)); list.push({ name, path: p });
  };
  push('收件箱', inbox);            // 需在 allowed 判定前放行
  for (const r of this.pathGuard.roots) push(`白名单 ${path.basename(r)}`, r);
  for (const q of quick) push(q.name, q.path);
  // 收件箱统一显示为 path:''，让前端与 file.list 语义一致
  const roots = list.map((r) => (r.path === inbox ? { name: r.name, path: '' } : r));
  // 去重：path:'' 只留一条
  ...
  this._rootsCache = { at: now, data: { roots } };
  return { roots };
}
```

- 收件箱必须出现且排第一；`path: ''`。
- `pathGuard.unrestricted` 与 `pathGuard.roots` 已存在，无需新增字段。
- 缓存 60s，`_persistLocalDirs()`（`/local/config`）末尾 `this._rootsCache = null`。

### 3.2 `_fileList` 异步化

```js
async _fileList(data) {
  const dir = this.pathGuard.validateAndResolve(data.path || '', true);
  const st = await fs.promises.stat(dir).catch(() => null);
  if (!st || !st.isDirectory()) throw E_NOFILE;
  const limit = clamp(Number(data.limit) || 500, 1, 2000);
  const ents = await fs.promises.readdir(dir, { withFileTypes: true });
  const names = ents.map(e => e.name).filter(notInternal).filter(glob);
  const truncated = names.length > limit;
  const picked = names.slice(0, limit);
  // 分块并发 stat，避免逐条串行 → 2000 条也只是几十毫秒
  const entries = [];
  for (let i = 0; i < picked.length; i += 50) {
    const chunk = picked.slice(i, i + 50);
    const stats = await Promise.all(chunk.map(n => fs.promises.stat(path.join(dir, n)).catch(() => null)));
    ...
  }
  return { resolvedPath: dir, entries, truncated };
}
```

- 顺序保留 `readdir` 顺序；stat 失败跳过（与原版一致）。
- `withFileTypes` 的 `isDirectory()` 优先，stat 失败但仍知道是目录时仍可展示（可选增强，保持简单：stat 失败跳过）。
- 事件循环让出点：`await` 每 50 条一批，心跳定时器不被饿死。
- 内部文件过滤（`.part.*`、`.inbox-latest.txt`、`text-*.txt`）保持原逻辑；server 端过滤保留（旧版兼容）。

## 4. C# 实现要点

- `AgentCore` 消息分支加：`else if (type == "file.roots") okData = HandleFileRoots();`
- `HandleFileRoots`：
  - `DriveInfo.GetDrives()` 里 `IsReady` 的盘符 → `{ name: d.Name, path: d.Name }`
  - `Environment.GetFolderPath(SpecialFolder.UserProfile/Desktop/MyDocuments/MyDownloads)` 存在则加入
  - 收件箱（`_pathGuard.InboxDir`）→ `{ name: "收件箱", path: "" }`
  - 白名单过滤：`_pathGuard.Unrestricted` 或路径等于/位于白名单内；`PathGuard` 增加 `public bool IsAllowed(string fullPath)`（复用现有前缀比对逻辑，不改 ValidateAndResolve 行为）
  - `GET /local` 不需要；不缓存（C# 端 26 次 `Directory.Exists` 毫秒级，简化实现，避免多线程缓存 bug）
- 保留 `PathDeniedException` 语义；UNC/保留名防护不改。

## 5. 服务端

```js
app.get('/api/devices/:deviceId/file-roots', auth.middleware('read'), async (req, res) => {
  if (req.auth.guestId) return 403 E_DENY '访客不能读取设备内容';
  if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
  try {
    const data = await hub.sendRpc(deviceId, 'file.roots', {}, 8000);
    res.json({ ok: true, data });
  } catch (err) {
    // 旧版 agent 不认识该 RPC：退化为只给收件箱，前端不报错
    if (err.code === 'E_INTERNAL' || /不支持的消息类型/.test(err.message || '')) {
      return res.json({ ok: true, data: { roots: [{ name: '收件箱', path: '' }] } });
    }
    status = E_DENY→403 / E_OFFLINE→503 / 400;
  }
});
```

## 6. 网页

### 6.1 骨架（index.html，`crumb-bar` 内）

```html
<div class="crumb-bar">
  <div class="crumb-left">
    <button id="btn-locations" class="crumb" type="button" aria-haspopup="true" aria-expanded="false">📁 位置 ▾</button>
    <button id="btn-browse-up" class="crumb ghost hidden" type="button" title="上一级">⬆</button>
  </div>
  <div class="crumbs" id="browse-crumbs"></div>
  <span id="v2-crumb-hint" class="muted small-text"></span>
  <div id="browse-locations" class="popover hidden" role="menu"></div>
</div>
```

- `crumb-bar` 需要 `position: relative`（新增或复用已有定位容器）。
- 下拉用绝对定位锚在按钮下方；点外部/按 Esc 关闭；`aria-expanded` 同步。
- `#browse-crumbs` 里原来的「收件箱」根 crumb 去掉（已由「位置」按钮承担），只保留路径文本 + ↻。

### 6.2 逻辑（app.js）

- `renderBrowse()`：根 crumb 改成按钮打开下拉；`⬆` 的显隐与禁用。
- `openLocations()`：取 `store.state.browseRoots`，没有则 `fetchRoots(dev)`（60s 缓存 + 按 deviceId 分键），渲染 `.picker-dir-item` 行（📁 名称 + mono 路径）。
- 点击项：`browse(item.path)`；`item.path === ''` → `browse('')`。
- 当前路径对应项高亮（`.on`）。
- 上一级：`parentOf(p)` 处理 `\` / `/`；Windows 盘符根 `C:\` 与 Unix `/` 返回自身 → 按钮禁用。
- 打开下拉时若设备离线/访客：直接渲染「设备离线，无法读取位置」空态，不发请求（与 browse 的离线处理一致）。

### 6.3 样式（style.css）

- `.popover` 通用锚定浮层：`position:absolute; top:calc(100% + 6px); left:0; z-index:...; background:var(--bg-surface); border:1px solid var(--border); border-radius:var(--radius-lg); box-shadow:var(--shadow-md); min-width:260px; max-height:320px; overflow:auto;`
- 列表行复用 `.picker-dir-item`（已存在）；新增 `.popover .picker-dir-item` 的 padding 微调、`.popover .picker-dir-item.on` 高亮。
- 窄屏（≤560px）：「位置」按钮文本保留，`#v2-crumb-hint` 隐藏已有规则可复用；浮层 `left:0; right:0;` 占满宽度。

## 7. CLI

```js
async function cmdRoots(ctx) {
  const hit = await resolveDeviceAny(ctx, ctx.positionals[0] || ctx.flags.device);
  const device = await ensureAwake(ctx, hit.profile, hit.device);
  const res = await api(hit.profile, 'GET', `/api/devices/${device.deviceId}/file-roots`);
  // 表格输出 name + path；--json 输出原始结构
}
```

- 注册 `case 'roots': return cmdRoots(ctx);`；帮助文本补一行。

## 8. 兼容与回滚

- 旧 server + 新 agent：agent 多一个 RPC 分支，不被调用即无影响。
- 新 server + 旧 agent：`file-roots` 兜底只给收件箱。
- 回滚 = 还原本任务提交；无数据迁移、无配置迁移。

## 9. 风险

| 风险 | 缓解 |
|---|---|
| 大目录 `readdir` 本身返回大数组占内存 | 只保留名字数组，stat 仅前 limit 条 |
| 盘符 `statSync` 在断开的网络盘上卡顿 | 候选生成只对盘符做 `Directory.Exists`/`stat`，卡顿上限为 systems 的 SMB 超时；C# 端用 `IsReady` 先判定，agent-node 端对盘符用 try/catch + 整体 60s 缓存 |
| 下拉浮层遮挡表格 | z-index 低于 modal（110），高于表格 |
