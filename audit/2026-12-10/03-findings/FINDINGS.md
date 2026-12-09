# 确认问题清单（FINDINGS）

> 只放「确认是问题」的条目；不确定是设计还是问题 → `DECISIONS.md`。
> 状态：`已修复` / `待修复` / `记录在案（不改）`。

## F-01 · agent-node 孤儿进程 100% CPU 死循环 🔴（已修复）

- **现象**：父进程（启动器/SSH 会话/测试脚本）意外死亡后，agent-node 写日志报 EPIPE →
  uncaughtException → 处理器里 console.error 再写 stderr 再抛 → 在异常处理器内无限递归，孤儿进程 99% CPU 永久死转。
- **证据**：`02-runs/local/spin-repro/`（ps 快照：kill -9 父进程后 20s 两个 agent 99.0%/97.5% CPU；sample 调用栈显示 TriggerUncaughtException → InspectorConsoleCall 循环）。
- **违反要求**：性能好/低功耗（README agent-node 节）；真实场景：`--console` 从 SSH 跑、run-mock Ctrl+C 都会触发。
- **修复**：`agent-node/src/power.js`（logger stderr 写入 try/catch）+ `agent-node/src/index.js`
  （stdout/stderr EPIPE 静默守卫；safeConsoleError；10 秒内 ≥10 次未捕获异常主动退出交给服务管理器重启）。
- **验证**：修复后同场景 agent 保持 0.0% CPU、退避重连日志正常（3s→10s→30s…）。

## F-02 · `ll devices` 全部环境失败仍 exit 0（安全）🟠（已修复）

- **现象**：Token 无效 / **证书指纹不匹配（中间人告警）** 时，`ll devices` 打印告警但退出码为 0。
  脚本 `ll devices && xxx` 会把完全失败当成成功；指纹告警被静默吞掉。
- **证据**：`02-runs/local/cli-debug-badtoken/badcert`（假 token → exit 0；假指纹 → exit 0）。
- **修复**：`skills/locallink/scripts/ll.mjs` `cmdDevices`：任一环境可达 exit 0，全部不可达 exit 1；`--json` 输出 `ok` 与退出码同源。
- **回归**：C-56/C-57 由失败转通过。

## F-03 · CLI 错误提示写死环境名 `--profile work|personal` 🟡（已修复）

- **现象**：设备名跨环境重名时提示「请显式传 --profile work|personal」，但实际环境名可能是别的（审计环境为 内网/云端），误导用户。
- **证据**：C-29 首次执行输出。
- **修复**：`resolveDeviceAny` 改为列出实际 profile 名（`--profile 内网|云端`）。

## F-04 · 用户输入校验错误码语义（记录在案，低优先级）🟡

- `POST text` 非字符串 → 400 `E_INTERNAL`；设备不存在 → 404 `E_NOFILE`（本意是"文件不存在"）。
  文案本身说人话，但错误码语义与文案不符，机器侧无法区分「输入错误」与「内部错误」。
- **建议**（待用户拍板是否统一）：输入类 `E_BAD_REQ`；设备不存在 `E_NODEVICE`。涉及 CLI/前端对码判断，改动面大，本轮不动。

## F-05 · `exec` 未知 shell 静默回退（记录在案）🟡

- `shell: "fish"` 不报错，agent 端 `SHELL_ALIASES` 回退为平台默认（bash/powershell）继续执行。
  安全上等价于默认 shell（无注入面扩大），但结果元数据与请求意图不符，调用方可能误以为用 fish 跑的。
- **建议**：服务端对 shell 白名单（bash/zsh/sh/ps/cmd/powershell）之外的值返回 400。

## F-05b · 上传 destPath 含反斜杠未在服务端前置校验（记录在案）🟡

- `X-Filename` 服务端会做 basename + 非法字符清洗，但 `X-Dest-Path` 原样透传给 agent；
  POSIX agent 上 `..\..\x.bin` 是合法文件名（不越界、无危害），Windows agent 的 PathGuard 会拒绝穿越。
  绝对路径与 Unix `../` 实测均被拦（B-04）。
- **建议**（低优先级）：服务端对两个 header 统一拒绝含 `/`、`\`、`..` 的值，错误更早更干净。→ D-12

## F-06 · CI 缺 pair-join-test（阻塞：token 权限）⚪

- `tests/pair-join-test.mjs` 存在但未列入 `.github/workflows/ci.yml`；改动已导出为 `pending-ci-workflow.patch`。
- GitHub OAuth token 无 `workflow` scope 无法推送 workflow 文件改动，需用户用有权限的凭据执行：
  `git apply audit/2026-12-10/pending-ci-workflow.patch && git commit -am "chore(ci)" && git push`。

## F-07 · 全站每次按 Esc 拋 `closeSshAuth is not defined` 🔴（已修复）

- **现象**：页面任意时刻按 Esc → `app.js:708 ReferenceError: closeSshAuth is not defined`。
- **根因**：157e67b 重构删除了 `closeSshAuth()` 函数与按钮绑定，但漏删了全局 Esc 处理器里的调用。
- **影响**：每次按 Esc 都产生一条页面错误（污染错误日志/监控），且该处理器后续代码被中断。
- **修复**：删掉该调用（弹窗 Esc 已由 openOverlay() 统一处理）；顺手补上「Esc 关设置菜单还原焦点」。
- **回归**：`02-runs/local/ui.md` U-49/U-ALL ✅（修复前 U-ALL 必红）。

## F-08 · 移动端发送/添加文件按钮触控 < 44px 🟡（已修复）

- `#btn-composer-send`（32px）/ `#btn-composer-file`（30px）在 390 档低于 R5 定的 44px 触控标准；发送是移动端最高频主操作。
- **修复**：`web/style.css` 移动端补 `min-height: 44px`。U-06 ✅。

## F-09 · 四个测试的跨平台可运行性（已修复，测试基建）🟡

| 文件 | 以前（macOS） | 修复 |
|---|---|---|
| `tests/browser-check.mjs` | 直接 spawn .exe → EACCES 崩 | 平台守卫，非 win32 跳过 |
| `tests/e2e-test.mjs` | exe 在仓库里存在，existsSync 没拦住，spawn EACCES | 判据改为平台而非文件存在 |
| `tests/multi-profile-agent-test.mjs` | 同上 | 同上 |
| `tests/guest-entry-check.mjs` | Chrome 路径写死 Windows playwright → ENOENT | 候选列表含 macOS/Linux Chrome |
| `tests/personal-e2e-test.mjs` | 验收全部通过后进程不退出（服务端不关，事件循环挂着）| 结束处 process.exit |

- **验证**：修复后 macOS 上 17 个测试文件 15 个可跑全绿（含 guest-entry-check 10/10、personal-e2e 7/7）；另 4 个是 Windows 专属，现在都能优雅跳过。
