# chemclin（100.110.167.25）测试阻塞记录

- 主机：`100.110.167.25`（Tailscale 名 `chemclin`，Windows，账号 nitameng903@）
- 探测时间：2026-12-10 · 审计执行时
- 实测：
  - `tailscale status` → `offline, last seen 20h ago`（relay "nue"）
  - `tailscale ping 100.110.167.25` → 连续超时
  - ICMP ping → 100% 丢包
  - TCP 22 / 443 / 8100 → 全部不可达（nc/curl 超时）
- 结论：该设备审计期间不在线，无法执行任何用例（既无法只读探测，也无法部署 mock）。
- 恢复后建议（下一个 agent）：
  1. `node audit/2026-12-10/run/real-env.mjs` 里把 chemclin 加到 probe 列表（只读 + 负向）；
  2. 若需 full 套件：在该机 `git clone` + `node audit/2026-12-10/run/api.mjs`（Windows 上 agent.exe 相关套件可跑，macOS 会优雅跳过）；
  3. 先确认它是否真的要作为「被控端」或「另一个中心服务器」参与。
- 原始探测产物：`tailscale-status.txt`（本目录）。
