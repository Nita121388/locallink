# 接手指南（新 agent 从这里开始）

## 30 秒了解局面

1. 读 `docs/polish/REQUIREMENTS.md` —— 需求与原则（不可变基线）。
2. 读 `docs/polish/PROGRESS.md` —— 干到哪了（**每次动手前后都要更新它**）。
3. 读最新一轮 `rounds/R*.md` —— 本轮上下文。
4. 在分支 `polish/product-audit` 上工作，**绝不 rebase/force-push master**。

## 怎么跑演示环境 & 截图

```bash
# 全链路 mock（服务端 + agent-node 设备模拟）：
node scripts/run-mock.mjs --no-agent --no-open   # 仅服务端（访客视角）
# 前后截图工具（打磨专用，稳定后用这条）：
node docs/polish/tools/shot.mjs --round R01 --phase before
```

- 截图输出：`docs/polish/screenshots/R01/before/*.png`、`after/*.png`。
- 修改代码 → 重跑 `--phase after` → 截图自动同名对比。
- agent-node 充当被控设备（macOS 可用，替代 Windows agent exe）。

## 子代理事故教训（2026-12-07）
- **中断子代理后必须重跑检查**：中断瞬间仍可能有延迟写入落盘（R3 实测：app.js 被写入多余 `}`，而此前的 node --check 已通过）。
  验收顺序固定为：`node --check 所有改动文件` → `shot.mjs` 跑通且无页面错误 → diff 复核 → commit。
- QA 类大范围任务必须拆 ≤15 分钟小任务或交带 bash 的 worker；纯只读 reviewer 易 30 分钟超时。
- 截图/调试页面错误优先用 shot.mjs（已增强 CDP 异常捕获：输出 file:line:col）。
- **子代理产出必须以落盘为准**：R5 实测 M3 返回了复述任务原文的幻觉文本但未改任何文件。验收一律 grep/读文件确认，返回文本只作参考。
- **workflowScript 内不能有裸反引号**：任务文本里的 markdown 反引号会与模板字符串冲突导致解析失败（R4 实测）。
  任务文本统一用普通引号或「」括起代码标识，或改用 "\n" 拼接的普通字符串。

## 每轮标准流程

1. 评审组并行出问题清单（引用 RUBRIC 编号 + 文件:选择器定位）。
2. Team Leader 汇总排优先级，写入 `rounds/Rxx.md`。
3. 开发组修改（一个 commit/轮或可 revert 的序列）。
4. QA 重跑截图 + `node tests/e2e-test.mjs`（能跑的部分）验证。
5. 更新 `PROGRESS.md` 事件日志 + 轮次状态。

## 数据安全红线

- 绝不修改/删除：`~/.locallink`、`server/config.json`（真实配置）、`tmp/` 既有数据、任何 `*.key`/`certs/`。
- 所有实验数据放 `tmp/polish-*`（已 gitignore 或只放截图进 git）。
- 删除用 `trash`，不用 `rm -rf`。
- 不向 git 提交密钥、证书、真实个人信息；截图只含 mock 演示数据。

## 团队分工（Team Leader 视角）

| 组 | 职责 | 产出 |
|---|---|---|
| 产品组 | 定位一致性、信息架构、文案原则 | 问题清单（RUBRIC A/D/F/G） |
| 设计组 | 视觉、布局、图标、层级 | 问题清单（RUBRIC C）+ 改法建议 |
| UX 组 | 交互流、状态反馈、可达性 | 问题清单（RUBRIC B） |
| 开发组 | 实施修改、重构、死代码清理 | commit + 改动说明 |
| QA 组 | 截图对比、回归验证 | 前后截图 + 验证结论 |
| 调研组 | 上网搜打磨方法论/竞品 | 每轮 1 份实验建议 + 好坏结论 |
