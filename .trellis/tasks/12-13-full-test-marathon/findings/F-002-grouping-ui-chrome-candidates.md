# F-002 grouping-ui-check 找不到 Chrome（候选路径缺 Windows）

- 严重级：P2（测试套件红，掩盖真回归信号）
- 状态：已修复
- 复现：`node tests/grouping-ui-check.mjs`（Windows，本机装了 Chrome）→ `找不到 Chrome：设置 CHROME_PATH 指向可执行文件`，exit 1，4s
- 诊断：Chrome 候选只有 macOS/Linux 三条；显式 `CHROME_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe` 复跑 → 10 通过 / 0 失败（tmp/baseline-2026-12-13/out/grouping-ui-check.with-chrome-path.log），套件本体健康。
- 违反：PRINCIPLES §10（测试可移植）。同仓正例：grants-ui-check / ca-trust-ui-check 都带 Windows 候选（含 playwright chromium 路径）。
- 修复：候选列表补 Windows 路径（Program Files ×2 + LOCALAPPDATA playwright chromium），与 grants-ui-check 对齐。
- 回归：修复后套件在本机直接跑通（PROGRESS 有记录）。
