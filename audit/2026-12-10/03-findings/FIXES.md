# 修复记录（FIXES）

> 每条：问题 → 改动文件 → 验证证据。分支 `audit/2026-12-10`。

## 代码修复

| ID | 改动 | 文件 | 验证 |
|---|---|---|---|
| F-01 | logger 写 stderr 容错 + 进程级 EPIPE 守卫 + 异常风暴自杀退出 | `agent-node/src/power.js`、`agent-node/src/index.js` | `run/repro-epipe-spin.mjs`：修复后 0.1% CPU / S 态；修复前 99% R 态 |
| F-02 | `devices` 全环境失败 exit 1；`--json` 的 `ok` 与退出码同源 | `skills/locallink/scripts/ll.mjs` | `02-runs/local/cli.md` C-56/C-57 ✅ |
| F-03 | 重名提示列出实际 profile 名 | 同上 | C-29 ✅ |
| F-07 | 删除已不存在的 `closeSshAuth()` 调用；Esc 关设置菜单还原焦点 | `web/app.js` | `02-runs/local/ui.md` U-49/U-ALL ✅ |
| F-08 | 移动端发送/添加文件按钮 ≥44px | `web/style.css` | U-06 ✅ |
| F-09 | 4 个测试跨平台守卫 / 退出 | `tests/browser-check.mjs`、`tests/e2e-test.mjs`、`tests/multi-profile-agent-test.mjs`、`tests/guest-entry-check.mjs`、`tests/personal-e2e-test.mjs` | macOS 全量重跑：grants-e2e 62/62、token-request 36/36、token-cli 21/21、reinstall 14/14、visibility 16/16、grants-cli 30/30、cli-ops 39/39、identity 34/34、pair-join 35/35、guest-entry 10/10、personal-e2e 7/7 ✅ |

## 回归验证矩阵（macOS 本机）

| 套件 | 结果 |
|---|---|
| `audit/…/run/api.mjs` | lan 58/58 + personal 21/21 ✅ |
| `audit/…/run/cli.mjs` | 39/39 ✅ |
| `audit/…/run/ui.mjs` | 22 ✅ / 1 ⚠️（D-09） |
| `docs/polish/tools/shot.mjs` | 14/14 场景出图、零页面错误 ✅ |
| 仓库既有 `tests/*`（可跨平台部分） | 全部通过（见上表） |

## 未改动（记录在案）

- F-04/F-05（错误码语义、未知 shell 静默回退）→ 见 FINDINGS「记录在案」，等用户确认是否统一。
- D-09（LAN 审批入口）→ 等用户拍板。
