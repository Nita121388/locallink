# PRD：设备改名历史（记录 + 查询，API / CLI / 网页）

## 背景

设备昵称（`label`）是用户可见身份（左栏、消息记录、审批页都用它），但目前改名是「覆盖式」：
旧名字在写入新名字的瞬间永久消失。现状证据：

- 改名唯一入口 `POST /api/devices/:deviceId/label`（`server/src/server.js:2678`），
  直接 `rawEntry.label = label` 覆盖写回 `config.json`；
- 只留了一行审计 `audit.write({ action: 'device.renamed', deviceId, label })`——**没有旧名**，
  且 audit 按天滚动、混着登录/exec/传输等无关事件、无清理策略，不适合做面向用户的查询；
- 没有任何接口能回答「这台设备以前叫什么」。

## 需求

### 1. 记录（写侧）

每次改名成功时，追加一条改名事件到**独立的小 JSONL**：`server/data/label-history.jsonl`。

记录字段：`{ ts, deviceId, from, to, actor }`

- `from` = 改名前的 label（空串表示原本没有名字）
- `to` = 改名后的 label
- `actor` = 谁改的（沿用 audit 的 actor 口径）
- 随机改名（`action: 'random'`）/ 建议名（`suggest`）/ 自定义名都必须记录
- 改名成功但新旧名字相同（幂等重复提交）：仍记录（保留「用户点过」的事实）——**决定：记录**，
  但查询侧可折叠连续同名事件。简化：本期不去重，原样记录。

### 2. 查询（读侧）

新增 `GET /api/devices/:deviceId/label-history`：

- 鉴权：`auth.middleware('read')` + `assertDeviceAccess(req, res, deviceId, 'read')`（与其它设备级接口一致，受 grant 管控）
- 查询参数：`limit`（默认 50，上限 500）
- 返回：`{ ok: true, deviceId, history: [{ ts, from, to, actor }] }`，**新→旧**倒序
- 无记录：`history: []`（200，不报 404）

### 3. CLI

```bash
ll.mjs label history <dev> [--limit 20] [--json]
```

- 人读：`2026-12-11 10:04  「打盹的水獭」→「客厅电脑」  (actor)`
- `--json`：`{ok, profile, deviceId, history:[...]}`
- 无历史：`（这台设备还没有改过名）`，退出码 0

### 4. 网页

⚙️ 设备菜单新增「🕘 名字历史」：拉取最近 5 条，用现有 toast/提示样式展示
`旧名 → 新名（时间）`；无历史时提示「还没有改过名」。不新增弹窗组件（复用现有交互，控制风险）。

## 非目标

- 不改动消息流 / 传输 / WSS 主链路
- 不做名字版本回滚（只读展示）
- 不做跨设备的管理员「全局改名台账」（后续可加 `?deviceId=all`）
- 不迁移历史 audit 日志里已有的 `device.renamed`（旧记录无 from，无法还原，从本期起记）

## 验收标准

1. 改名一次后 `label-history.jsonl` 新增一行，字段 `{ts, deviceId, from, to, actor}` 完整，`from` 是旧名。
2. 连续改 3 次，`GET .../label-history` 返回 3 条且新→旧有序。
3. `limit` 生效（`?limit=2` 返回 2 条）；越界/非法值回落默认，不 500。
4. 跨设备查询：无 read 授权返回 403 `E_NO_GRANT`（与其它接口一致）；有授权可读。
5. CLI `label history <dev>` 人读与 `--json` 均正确；无历史退出码 0。
6. 网页「名字历史」入口点开能显示最近改名，无历史给提示。
7. **性能证据**：改名接口 p95 延迟与改前无显著差异；`label-history.jsonl` 行数 ≥ 1 万时查询仍 < 50ms（脚本验证）。
8. 回归：`tests/cli-ops-test.mjs`、`tests/grants-cli-test.mjs`、`tests/e2e-test.mjs` 相关子集通过。

## 性能约束（本需求的硬指标）

- 写侧：一次 `fs.appendFile`（异步，与 audit 同模式），不得同步写、不得重写整个文件。
- 读侧：只读本设备过滤后的小文件内容；**禁止**在启动时全量加载进常驻内存 Map
  （设备数是常数级，但没必要为低频查询常驻内存）。
- 单文件上限保护：超过 5 MB 时按「保留最近 N 行」重写一次（借用 `messageStore` 的 compact 思路），
  改名是低频人工操作，5 MB 相当于十万级事件，几乎不可能触发，但要有兜底。
