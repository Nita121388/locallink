# R01 · QA 组（超时，范围拆分处理）

> 状态：❌ 超时终止（30 分钟上限，76 次工具调用仍在收集，未产出最终清单）。

## 决定

- 不重派完整 QA 评审（任务对纯只读评审过重）。
- QA 范围拆分吸收：
  - E1 死代码 / E3 CSS 冗余 → 已由设计组覆盖（design #6 #20，`.banner/.data-table/.crumb-btn/.seg-btn` 等）。
  - E2 文案散落映射 → 由实施轮（R2）用 grep 直接生成，不再单独评审。
  - E4 事件泄漏 → UX 组已覆盖（ux #16 灯箱 `document.onkeydown` 覆盖赋值、#10 删除保护不一致）。
  - 测试覆盖审计 → 以「每轮改了哪里就补哪个回归」的方式滚动进行，R10 汇总。
- 教训（写入 HANDOFF）：QA 类大范围任务必须拆成 ≤15 分钟的小任务，或改用带 bash 的 worker 直接产出。

## 已知环境事实（TL 补充）

- `tests/browser-check.mjs` 等 e2e 依赖 Windows `agent/bin/LocalLinkAgent.exe`，macOS 上不可直接运行。
- 本轮回归手段：`node --check` 语法检查 + `docs/polish/tools/shot.mjs` 截图对比 + 人工验看。
