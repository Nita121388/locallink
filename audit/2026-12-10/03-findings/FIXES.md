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

## 拍板落地（D-01..D-12，2026-12-10 用户批准按建议方案执行）

| ID | 改动 | 文件 | 验证 |
|---|---|---|---|
| F-10（D-01） | `grant/token request --json` 不等待时 exit 0（status:'pending' 区分），不再打断脚本 && 链 | `skills/locallink/scripts/ll.mjs`、`tests/grants-cli-test.mjs`、`tests/token-cli-test.mjs` | grants-cli 31/31 · token-cli 22/22 ✅ |
| F-11（D-02/03/04） | presence 非法枚举 400；label/guest 名字/emoji/text 非字符串/空口令 → `E_BAD_REQ`；grant/token 理由 >200 字直接拒（不再静默截断） | `server/src/server.js`、`server/src/grants.js`、`server/src/tokenRequests.js` | 决策冒烟 21/21 ✅ |
| F-12（D-07） | 登录锁定文案说明「已临时锁定」+ retryAfterSec，不再让人误以为口令记错 | `server/src/server.js`（guardAuthRate） | 冒烟：锁定期内正确口令 429 且文案含「锁定」 ✅ |
| F-13（D-09） | LAN 管理员（SSH 认证）也能看到审批入口：isApprover 去掉 personal 门 | `web/v2.js` | grants-ui-check 25/25（原 1 失败项转绿） ✅ |
| F-14（D-11） | 删除设备级联清消息历史 + 暂存文件；GET messages 对已删设备 404 | `server/src/server.js` | 冒烟：purgedMessages=2、删后 404、messages.jsonl 无残留 ✅ |
| F-15（D-12） | upload 对 X-Filename/X-Dest-Path 前置拒绝 UNC/盘符/绝对路径/../目录段（两种分隔符都拦） | `server/src/server.js` | 冒烟：四类恶意路径均 400，合法子目录放行 ✅ |
| F-16 | 侧栏凭证申请「获批后安装命令不出现」竞态：SSE `token.decided` 总比 3s 轮询先到并 stopPolling，install 永远拿不到；改为待办清空时用 pollSecret 补拉一次结果 | `web/components/installGuide.js` | browser-check 98/98（新增「申请→批准→自动出安装命令」链路用例） ✅ |
| F-17 | 陈旧 UI 断言对齐现网（非功能改动）：`tests/e2e-test.mjs` 测试 26、`tests/browser-check.mjs` 3a/3b/10 段仍在断言已移除的 `btn-ssh-admin`/`ssh-auth-overlay`/`skill-token-name` 等；换成 `btn-admin-identity`/`admin-identity-*`/`#install-guide` 新流程 | `tests/e2e-test.mjs`、`tests/browser-check.mjs` | 两套件转绿；baseline（改动 stash 后）复现同一断点，确认属既有陈旧用例而非本次功能改动 ✅ |

## 回归验证矩阵（2026-12-10 拍板落地后重跑）

### Windows 本机（本次改动后）

| 套件 | 结果 |
|---|---|
| `run/decisions-smoke.mjs`（新增） | 21/21 ✅（D-02/04/07/11/12 逐项验证） |
| `tests/grants-cli-test.mjs` | 31/31 ✅ |
| `tests/token-cli-test.mjs` | 22/22 ✅ |
| `tests/grants-ui-check.mjs` | 25/25 ✅（D-09 原 1 失败转绿） |
| `tests/grants-e2e-test.mjs` | 62/62 ✅（补 D-04 超长理由用例） |
| `tests/e2e-test.mjs` | 28/28 ✅（D-02 断言改为 400；测试 26 陈旧 UI 断言对齐现网） |
| `tests/cli-ops-test.mjs` | 全绿 ✅ |
| `tests/token-request-test.mjs` | 36/36 ✅ |
| `tests/guest-entry-check.mjs` | 10/10 ✅ |
| `tests/identity-stability-test.mjs` | 34/34 ✅ |
| `tests/pair-join-test.mjs` | 全绿 ✅ |
| `tests/reinstall-identity-test.mjs` | 14/14 ✅ |
| `tests/visibility-check.mjs` | 16/16 ✅ |
| `tests/multi-profile-agent-test.mjs` | 14/14 ✅ |
| `tests/browser-check.mjs` | 98/98 ✅（原 3a/3b/10 段陈旧 UI 断言重写；逼出并修复 SSE/轮询竞态 F-16） |
| `tests/personal-browser-check.mjs` | 22/22 ✅ |

### 审计首轮（macOS 本机，参考）

| 套件 | 结果 |
|---|---|
| `audit/…/run/api.mjs` | lan 58/58 + personal 21/21 ✅ |
| `audit/…/run/cli.mjs` | 39/39 ✅ |
| `audit/…/run/ui.mjs` | 22 ✅ / 1 ⚠️（D-09，现已修复） |
| `docs/polish/tools/shot.mjs` | 14/14 场景出图、零页面错误 ✅ |

## 未改动（记录在案）

- F-05（未知 shell 静默回退）→ 未列入本次拍板范围，仍待专项（建议：服务端 shell 白名单）。
- E_NOFILE→E_NODEVICE 错误码更名（F-04 后半项）→ 涉及 CLI/前端多处判断，留待后续专项。
- D-05 / D-06 / D-08 / D-10 → 用户确认保持现状，无改动（见 DECISIONS.md 拍板结果）。
- D-09（LAN 审批入口）→ 已拍板方案②并落地（F-13）。
- 「补 pair-join-test 进 CI」的 workflow 改动仍因 token 缺 workflow scope 未推送（`pending-ci-workflow.patch`）。
