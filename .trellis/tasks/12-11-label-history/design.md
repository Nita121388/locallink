# 设计：设备改名历史

## 1. 边界与落点

| 层 | 文件 | 职责 |
|---|---|---|
| 存储 | `server/src/labelHistory.js`（新建） | 追加写 + 按设备查询 + 超大 compact |
| 路由 | `server/src/server.js` | 改名路由追加记录；新增 GET 查询路由 |
| CLI | `skills/locallink/scripts/ll.mjs` | `label history` 子命令 |
| 前端 | `web/app.js` + `web/index.html` | ⚙️ 菜单「名字历史」入口 |
| 测试 | `tests/label-history-test.mjs`（新建） | 契约 + 性能 |

## 2. `LabelHistoryStore`

```js
export class LabelHistoryStore {
  constructor(filePath, { maxBytes = 5 * 1024 * 1024, keepLines = 20000 } = {})
  append({ deviceId, from, to, actor })   // 同步? 否：异步 appendFile，失败只打日志
  list(deviceId, { limit = 50 } = {})     // 同步 readFileSync + 逐行 JSON.parse（文件小，低频）
}
```

要点：

- `append` 用 `fs.appendFile`（与 `audit.js` 同模式），**不阻塞请求**；写失败 `console.error`，不影响改名主流程。
- `list` 用 `fs.readFileSync` 读全文 → 按 `deviceId` 过滤 → 取尾部 `limit` 条 → `reverse()`。
  文件是本设备事件的小子集来源，全量读一次是毫秒级（1 万行 ≈ 1 MB）。
- compact 兜底：`append` 后若 `fs.statSync().size > maxBytes`，重写只保留最后 `keepLines` 行。
  用「写入 `.tmp` → `rename`」原子替换，避免半截文件。
- 文件路径来自 `config.storage`/`config.dataDir`：新增 `storage.labelHistoryFile`
  （默认 `<dataDir>/label-history.jsonl`），沿用 `config.js` 现有约定，缺省不崩。

## 3. 改名路由改动（`server/src/server.js:2678`）

```js
// 记录旧名（必须在 rawEntry.label 覆盖之前取）
const prevLabel = entry.label || '';
...
entry.label = label;
hub.setDeviceLabel(deviceId, label);
labelHistory.append({ deviceId, from: prevLabel, to: label, actor: req.auth.actor });
audit.write({ action: 'device.renamed', actor: req.auth.actor, deviceId, from: prevLabel, label });
```

- audit 行顺带补 `from`，零成本提升审计质量（不改 code）。
- `random` / `suggest` / 自定义三条路径共用同一段收尾，只改一处。

## 4. 查询路由

```js
app.get('/api/devices/:deviceId/label-history', auth.middleware('read'), (req, res) => {
  const { deviceId } = req.params;
  const entry = config.devices.find((d) => d.deviceId === deviceId);
  if (!entry) return res.status(404).json({ ok:false, code:'E_NODEVICE', msg:'设备不存在' });
  if (!assertDeviceAccess(req, res, deviceId, 'read')) return;
  const limitRaw = Number(req.query.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 500) : 50;
  res.json({ ok: true, deviceId, history: labelHistory.list(deviceId, { limit }) });
});
```

## 5. CLI

`cmdLabel` 增加分支：`ctx.positionals[0] === 'history'` → `cmdLabelHistory`。

```bash
ll.mjs label history <dev> [--limit N] [--json]
```

- 走 `resolveDeviceAny` 解析设备 + profile（跨环境自动路由，与 `label` 一致）
- `GET /api/devices/:id/label-history?limit=N`
- 人读每行：`2026-12-11 10:04  「旧」→「新」  actor`
- 空历史：`（这台设备还没有改过名）`，exit 0
- `--limit` 走 flags 数字解析，非法 → 用默认 20

## 6. 前端

- `web/index.html`：⚙️ 菜单加 `<button id="btn-rename-history">🕘 名字历史</button>`
  （与 `btn-rename-custom` 相邻）
- `web/app.js`：onclick → `GET .../label-history?limit=5` → 拼接字符串 → 现有 toast 展示
  （长文本用 `alert` 兜底更可读；决定：用 `alert`，因为改名历史是列表，toast 会截断）
- 无历史 → `alert('这台设备还没有改过名')`

## 7. 错误矩阵

| 情形 | 结果 |
|---|---|
| 设备不存在 | 404 `E_NODEVICE`（spec：新代码禁用 E_NOFILE） |
| 无授权（跨设备，enforce 开） | 403 `E_NO_GRANT` + `hint.requestUrl`（沿用 `assertDeviceAccess`） |
| `limit` 非法（`abc` / `0` / `-5`） | 回落 50，200 |
| `limit` 超上限 | 截到 500 |
| 历史文件不存在 | `history: []`，200 |
| 历史文件有坏行 | 跳过坏行，其余正常返回（不 500） |
| 改名写历史失败（磁盘满） | 改名仍成功 200，历史丢失，日志报错（可接受：名字是主数据，历史是辅数据） |

## 8. 测试计划

`tests/label-history-test.mjs`（自起 server + 桩，或直接单元测 store）：

1. **Store 单元**：append 3 条 → list 倒序、limit 生效、跨设备隔离、坏行跳过、compact 触发。
2. **API**：改名 → 查历史，`from` 正确；404；403（跨设备无 grant，需 grant 测试脚手架支持）。
3. **CLI**：`label history <dev>` 人读/JSON/空历史（可复用 `tests/cli-ops-test.mjs` 的模式）。
4. **性能脚本**：灌 10000 行 → `list()` 计时，断言 < 50 ms（宽松，CI 稳）。

## 9. 风险与回滚

- 风险：`server.js` 可读性下降 → 逻辑全在 `labelHistory.js`，路由只 10 行胶水。
- 风险：历史文件增长 → compact 兜底 + 低频事件，实测风险极低。
- 回滚：删路由 + 一行 append 即可恢复旧行为，历史文件留存不影响任何逻辑。
