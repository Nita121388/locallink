# F-003 browser-check「批量文件发送完成」偶发超时——测试断言落后于 12-10 聚合设计

- 严重级：P2（验收套件红，掩盖真回归信号；非产品 bug）
- 状态：已修复
- 复现：本机连续 3 次复现（基线 + 2 次，tmp/bc-run*.log）：等待 `.file-card .file-name` 含 batch-2.txt 超时 20s，其余 84 项全过。
- 根因（CDP 插桩实锤，tmp/bc-probe.log）：
  - 测试连发 2 个小文件（btach-1.txt / batch-2.txt），两条 file 消息间隔 < 3s（GROUP_GAP_MS），按 12-10 消息批量聚合设计**折叠成一个文件组**（DOM：`msg-group file-group togglable, count=2, open=false`）。
  - 折叠态不渲染子卡（messageGroup.js：`if (!collapsed)` 才渲染 `.group-items`），所以 `.file-card .file-name` 永远不出现 → 20s 超时。
  - 「偶发」的真相：机器慢时两条消息间隔 > 3s 不成组、退化为两张独立卡，恰好让旧断言通过；机器快（常态）反而稳定失败。基线 3/3 全失败证明本机上已是确定性失败。
- 修复（只改测试，产品行为符合设计）：
  - 等待条件改为「2 个文件的文件组」或（慢机兜底）「独立卡含 batch-2.txt」；
  - 新增断言：组默认折叠不渲染子卡、组头汇总诚实（2 项 / 字节数）、点组头展开后两张文件卡齐全（两个文件名都在）；
  - 「待发列表清空」改为轮询等待（原实现存在与上传完成的竞态）。
- 回归：连续 3 次全绿 106/0（tmp/bc-run4/5/6.log）。
