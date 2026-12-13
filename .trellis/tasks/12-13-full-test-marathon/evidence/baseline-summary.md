# 测试马拉松基线汇总 — 2026-12-13

环境：Windows / Git Bash，node v22.18.0，repo @ audit/2026-12-10（ca6b1b5）
执行方式：`node tests/<name>.mjs` 逐套件串行，单套件上限 480s（GNU timeout，按子 PID 杀进程）
总耗时：约 295s（≈5 分钟）

## 结果表

| # | 套件 | 状态 | 耗时 |
|---|------|------|------|
| 1 | e2e-test | PASS | 44s |
| 2 | personal-e2e-test | PASS | 29s |
| 3 | local-cli-test | PASS | 5s |
| 4 | cli-ops-test | PASS | 16s |
| 5 | device-apps-unit | PASS | 0s |
| 6 | device-apps-test | PASS | 5s |
| 7 | device-apps-agent-test | PASS | 15s |
| 8 | grouping-test | FAIL | 0s |
| 9 | grants-e2e-test | PASS | 2s |
| 10 | grants-cli-test | PASS | 10s |
| 11 | grants-ui-check | PASS | 11s |
| 12 | ca-distributor-test | PASS | 1s |
| 13 | ca-trust-ui-check | PASS | 22s |
| 14 | token-request-test | PASS | 1s |
| 15 | token-cli-test | PASS | 3s |
| 16 | pair-join-test | PASS | 8s |
| 17 | multi-profile-agent-test | PASS | 19s |
| 18 | identity-stability-test | PASS | 1s |
| 19 | reinstall-identity-test | PASS | 1s |
| 20 | visibility-check | PASS | 5s |
| 21 | guest-entry-check | PASS | 4s |
| 22 | label-history-test | PASS | 5s |
| 23 | networks-cli-test | PASS | 2s |
| 24 | browser-check | FAIL | 63s |
| 25 | personal-browser-check | PASS | 12s |
| 26 | grouping-ui-check | FAIL | 4s |
| 27 | agent-self-update-test | PASS | 7s |

## 统计

- PASS: 24
- FAIL: 3
- TIMEOUT: 0
- SKIP: 0
- 总计: 27

## 失败清单（一句话原因）

1. **grouping-test** — 启动即崩：测试内部用绝对 Windows 路径动态 `import()`，触发 `ERR_UNSUPPORTED_ESM_URL_SCHEME`（Windows 上绝对路径须为 `file://` URL）；属测试代码 Windows 兼容缺陷，非产品断言失败。
2. **browser-check** — 「批量文件发送完成」等待超时；其余 84 项断言全部通过。**已知遗留，非新回归**（本次复现）。
3. **grouping-ui-check** — 启动即退出：找不到 Chrome——候选路径只写死 macOS/Linux，无 Windows 路径；本机 Chrome 实际存在。属测试可移植性缺陷，非产品回归。诊断补充：显式设 `CHROME_PATH` 后同套件 10 通过 / 0 失败（见 `out/grouping-ui-check.with-chrome-path.log`）。

## 结论

- 0 个 TIMEOUT，产品功能层面无新增回归：3 个失败中 1 个为已知遗留（browser-check），2 个为测试脚本的 Windows 可移植性缺陷（grouping-test 的 ESM 路径、grouping-ui-check 的 Chrome 探测），均不影响产品判定。
- 本机 Chrome 存在于 `C:\Program Files\Google\Chrome\Application\chrome.exe`，且 Playwright chromium（LOCALAPPDATA）可被其余 UI 套件正常使用。
