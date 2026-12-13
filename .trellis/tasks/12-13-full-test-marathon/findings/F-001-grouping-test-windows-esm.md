# F-001 grouping-test 在 Windows 上启动即崩（ESM 绝对路径导入）

- 严重级：P2（测试套件红，掩盖真回归信号）
- 状态：已修复
- 复现：`node tests/grouping-test.mjs`（Windows，node v22.18.0）→ ERR_UNSUPPORTED_ESM_URL_SCHEME，exit 1，0s
- 根因：`await import(path.join(root, 'web', 'grouping.js'))` 把 `E:\...` 绝对路径直接传给 ESM 动态导入；Windows 上绝对路径必须是 `file://` URL。
- 违反：PRINCIPLES §10（测试可移植）。
- 修复：`pathToFileURL(...).href`。同类先例：仓库历史「硬编码环境名被修」。
- 回归：修复后 22 断言全绿（见 F-002 提交内联验证 / PROGRESS）。
