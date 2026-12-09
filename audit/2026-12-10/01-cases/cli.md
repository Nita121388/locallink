# CLI 用例设计（C-xx）

> 对象：`skills/locallink/scripts/ll.mjs`（v2.2.0）。在隔离 mock 环境（LAN + personal 双服务器）执行。
> 断言：退出码、stdout 关键字段、`--json` 契约、错误文案（说人话 + 不泄漏栈）。

## 1. 自检与身份（C-01..C-10）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| C-01 | 正 | `ll doctor` | 全绿：配置/证书指纹/Token/环境 |
| C-02 | 正 | `ll info` | 模式/版本/指纹/配对开关 |
| C-03 | 正 | `ll whoami` | 身份 + 授权概况 |
| C-04 | 正 | `ll devices --json` | 聚合设备，每台带 profile/profileLabel |
| C-05 | 反 | 无任何配置时 `ll devices` | 明确引导初始化，非栈 |
| C-06 | 正 | `ll login --device --device-token` | 绑定设备身份 |
| C-07 | 正 | `ll login --master` | 个人模式主人登录 |
| C-08 | 正 | `ll login --logout` | 清除 Cookie 文件 |
| C-09 | 正 | `ll login --ip-claim` | 本机 IP 认领管理员 |
| C-10 | 反 | 错误主口令 | 明确错误 + 剩余尝试次数 |

## 2. 文本收发（C-15..C-20）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| C-15 | 正 | `send-text <dev> hello` | 成功 + 消息 ID |
| C-16 | 正 | `send-text --title "标题"` | 标题透传 |
| C-17 | 正 | `send-text @file` | 文件内容发送 |
| C-18 | 反 | 不存在的设备名 | 明确「找不到设备」+ 建议 `devices` |
| C-19 | 反 | send-text 空参数 | 用法提示 |
| C-20 | 正 | `get-text` | 最新收件箱 |

## 3. 文件（C-21..C-30）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| C-21 | 正 | `ls <dev>` | 白名单目录列表 |
| C-22 | 正 | `ls -p *.log` | 过滤生效 |
| C-23 | 反 | `ls` 非白名单路径 | 403 说人话 |
| C-24 | 正 | `push <dev> file` | 落盘 + sha256 校验 |
| C-25 | 正 | `push --overwrite` | 覆盖成功 |
| C-26 | 正 | `push` 目标同名不带 flag | 拒绝并提示两选项 |
| C-27 | 正 | `pull <dev> path` | 下载 + 校验一致 |
| C-28 | 正 | `pull --msg <msgId>` | 取回服务端暂存 |
| C-29 | 反 | `pull` 不存在路径 | 明确错误 |
| C-30 | 正 | 大文件（≥100MB）push/pull | 进度 + 完整性 |

## 4. 执行（C-31..C-34）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| C-31 | 正 | `exec <dev> 'echo ok'` | 退出码 0 + stdout |
| C-32 | 正 | `exec` 非零退出码 | 透传 exitCode |
| C-33 | 正 | `--timeout 1000` + 长任务 | 超时标记 + 进程被杀 |
| C-34 | 反 | exec 到 receive-only 设备 | 403 说人话 |

## 5. 历史（C-35..C-38）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| C-35 | 正 | `history <dev>` | 逆序列表 |
| C-36 | 正 | `history --offline` | 绝不上传（网络请求断言） |
| C-37 | 正 | `history --delete <msgId>` | 单条删除，默认保留被控机文件 |
| C-38 | 反 | `--clear` 不带 `--yes` | 拒绝执行（危险确认） |

## 6. 运维（C-39..C-48）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| C-39 | 正 | `wake <dev>` 离线 | 等待语义 + 超时提示 |
| C-40 | 正 | `label <dev> 新名` | 改名全站同步 |
| C-41 | 正 | `label --random` | 随机名 |
| C-42 | 正 | `avatar --emoji 🐱` | 生效 |
| C-43 | 正 | `transfers` / `transfers cancel` | 列表 + 取消 |
| C-44 | 正 | `storage` / `storage cleanup --yes` | 占用 + 释放 |
| C-45 | 正 | `guests <dev>` / files / accept / reject | 全链路 |
| C-46 | 正 | `guests block/unblock` | 生效 |
| C-47 | 正 | `device rm --yes` | 移除 + 授权清理 |
| C-48 | 正 | `device presence receive-only` | exec 立即被拒 |

## 7. 授权与凭证（C-49..C-58）

| ID | 类型 | 用例 | 预期 |
|---|---|---|---|
| C-49 | 正 | `grant request --reason --wait` | 等待批准 |
| C-50 | 正 | `grant pending/approve/deny` | 管理员侧闭环 |
| C-51 | 正 | `grant list` | 我的授权 + 状态 |
| C-52 | 正 | `grant revoke` | 主动放弃 |
| C-53 | 反 | grant 后越权操作 | 403 提示申请 |
| C-54 | 正 | `token request --reason --wait` | 申请→获批→自动写入本机配置 |
| C-55 | 反 | token 申请被拒 | 明确拒绝 + 理由 |
| C-56 | 正 | 获批 token 直接可用（不再找管理员） | 361ddf0 行为 |
| C-57 | 正 | `login --ssh` | 打印核销命令 |
| C-58 | 正 | 多 profile：设备名自动路由 | 未传 --profile 时正确路由 |

## 输出契约（贯穿）

- `--json` 输出必须可 `JSON.parse`（机器可审计）
- 非 `--json` 输出：进度条/表格对齐，emoji 稳定
- 一切错误：一行人话 + 一行建议；无 Node 栈打印
- 中文/emoji 在管道（`| head`）下不截断错乱
