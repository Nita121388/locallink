# 实施清单

## Step 1：Store（server/src/labelHistory.js）
- [ ] 按 design.md §2 实现 `LabelHistoryStore`（append / list / compact / 坏行跳过）
- [ ] `config.js` 增 `storage.labelHistoryFile`（默认 `<dataDir>/label-history.jsonl`）

## Step 2：路由接线（server/src/server.js）
- [ ] 改名路由（:2678）：`entry.label` 覆盖前取 `prevLabel`；成功后 `labelHistory.append(...)`；audit 行补 `from`
- [ ] 新增 `GET /api/devices/:deviceId/label-history`（design §4，含 limit 校验与错误矩阵）
- [ ] 确认三条改名路径（custom/random/suggest）只走一处收尾

## Step 3：CLI（skills/locallink/scripts/ll.mjs）
- [ ] `cmdLabel` 分支 `history` → 新 `cmdLabelHistory`（resolveDeviceAny + GET + 人读/JSON/空历史）
- [ ] HELP 补行；`--limit` flag 解析

## Step 4：前端（web/index.html + web/app.js）
- [ ] ⚙️ 菜单「🕘 名字历史」按钮 + onclick（alert 展示最近 5 条）

## Step 5：测试（tests/label-history-test.mjs）
- [ ] Store 单元 6 项（design §8.1）
- [ ] API 契约：from 正确 / 404 / limit 回落截断 / 空历史 200
- [ ] CLI 人读 + JSON + 空历史
- [ ] 性能：10000 行 list < 50ms
- [ ] 回归：cli-ops / grants-cli / e2e 子集

## 验证命令
```bash
node --check server/src/labelHistory.js
node tests/label-history-test.mjs
node tests/cli-ops-test.mjs
node tests/grants-cli-test.mjs
node tests/e2e-test.mjs   # 若环境可用
node skills/locallink/scripts/ll.mjs label history <dev> --json
```

## Review 门
- Step 2 完成后：确认改名接口语义未变（旧客户端无感知）
- Step 5 完成后：trellis-check 全量核查
