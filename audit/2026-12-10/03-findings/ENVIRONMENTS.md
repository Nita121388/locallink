# 环境连通性快照（2026-12-10 探测）

| 环境 | 地址 | 模式 | 状态 | 可用测试方式 |
|---|---|---|---|---|
| 本机真部署 | `https://127.0.0.1:8100`（server pid 11375 + agent-node pid 6608/8137） | lan | ✅ 在线，`guestEnabled:true`，`masterConfigured:false`，commit 8b0920f dirty | 只读探测 + 负向用例（不改数据） |
| 云端真部署 | `https://door.break.ccwu.cc` | personal | ✅ 在线，linux-x64 node v22.18.0，`guestEnabled:false`，`masterConfigured:true`，pairing 开 | 只读探测 + 负向用例（无主口令） |
| chemclin | `100.110.167.25`（Tailscale, Windows） | — | ❌ Tailscale 显示 offline 20h，SSH(22)/ping/8100 全部超时 | 阻塞。见 `chemclin/BLOCKED.md` |
| 隔离 mock（本目录自建） | `tmp/audit-mock/`（每轮重建） | 可切 lan/personal | ✅ 按需 | 全量正反向用例 |

## 探测原始数据

- `local/server-info.json`：本机 /api/server/info 快照
- `cloud/server-info.json`：云端 /api/server/info 快照
- `chemclin/tailscale-status.txt`：Tailscale 状态输出
