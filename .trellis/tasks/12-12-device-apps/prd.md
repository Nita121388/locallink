# 设备小程序：注册、发现与一键调用

## 背景

打包机等设备上已有成熟的手工脚本（打包、拉代码、上传 FTP），但调用方式是「人登上去双击」。
AnyDoor 现有「受控执行」要求调用方现写命令：脚本正文要传过去，参数没有约束，且调用方必须知道命令怎么写。

## 目标

设备主人在本机放一个「小程序目录」（脚本 + 清单），任何有权限的调用方在网页上点按钮、填参数即可运行。
调用方只发送 `appId + 参数`，脚本正文永远不离开设备。

## 非目标（MVP 不做）

| 暂不做 | 原因 |
|---|---|
| C# Agent（`agent/`）支持 | 需重编译 .NET，先用 agent-node 验证 |
| 产物自动回传 | 依赖文件通道二次开发，单独一期 |
| 定时 / 事件触发 | 需求未定 |
| 目录实时监视（热更新） | 上线扫一次足够验证 |
| 每个小程序单独授权 | 先沿用 exec 的闸门 |

## 用户故事

1. 作为设备主人，我把 `auto-package/` 放进 `apps\` 目录，同事就能在我电脑上跑打包，不用我教他命令。
2. 作为调用方，我在设备详情里看到「自动打包」卡片，填版本号，点运行，看到日志和退出码。
3. 作为设备主人，我随时删掉那个目录，小程序就从别人界面上消失（下次上线刷新）。
4. 作为管理员，我在审计日志里能看到「谁、什么时候、用什么参数、跑了哪个小程序」。

## 功能需求

### FR-1 注册（设备本机）

```
<agent 安装根>/apps/<appId>/
    manifest.json     必填
    run.ps1 | run.bat | run.sh   必填其一
```

`manifest.json` 字段：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | string | 否 | 缺省取目录名，必须与目录名一致 |
| `name` | string | 是 | 显示名 |
| `description` | string | 否 | 一句话说明 |
| `icon` | string | 否 | 单个 emoji |
| `run` | string | 否 | 缺省自动找 `run.ps1` / `run.bat` / `run.sh` |
| `timeoutSec` | number | 否 | 缺省 300，上限 3600 |
| `confirm` | boolean | 否 | 缺省 false；true 时调用方需二次确认 |
| `params` | array | 否 | 参数声明，见下 |

参数字段：`id`（字母开头，小写+数字+下划线）、`label`、`type`（`string` / `choice` / `secret`）、`required`、`default`、`options`（choice 必填）、`placeholder`、`hint`、`showIf`（`{id, equals}` 条件显示）。

### FR-2 发现与上报

- agent 连接成功后扫描 `<安装根>/apps/`，每个目录读 manifest，成功后发 `apps.list`（RPC 通知，不阻塞）。
- manifest 解析失败或缺少 run 脚本 → 该目录跳过，并在 `apps.list` 的 `invalid` 数组里带原因（供排查，不展示给调用方）。
- 服务端把清单缓存进内存 + 落一条 `data/apps.json`（重启可回放），设备离线时前端仍能看到清单，但标记「上次在线」。

### FR-3 调用接口

```
GET  /api/devices/:deviceId/apps          auth: read
POST /api/devices/:deviceId/apps/:appId/run   auth: exec
```

`POST` 请求体：`{ params: { ... }, timeoutSec?: number }`，**不接受脚本正文**。
响应复用现有 exec 结构：`{ ok, data: { exitCode, stdout, stderr, durationMs, ... } }`。

闸门顺序（与 `/exec` 完全一致，缺一不可）：

1. `exec` scope
2. 设备非 mobile（协议层禁止）
3. Grant 策略开启时校验授权
4. 目标机 `presence === 'available'`
5. appId 存在于该设备上报的清单中

### FR-4 执行（agent-node）

1. 校验 appId、参数名与类型（不认识的参数忽略，必填缺失报错）。
2. 参数以环境变量注入：`LL_APP_<PARAM_ID 大写>`，值原样传递，**不拼接命令行**。
3. 工作目录 = 该小程序目录；stdout/stderr 沿用 ExecRunner 的截断规则。
4. 超时取 `min(max(manifest.timeoutSec, 1), 3600)`，调用方可缩短不可延长。
5. 结果回 `app.result`，服务端落一条 `kind: 'exec'` 记录，`data` 里带 `appId` 与参数快照。

### FR-5 前端

设备详情主头新增「🧩 小程序」视图（与「聊天」「列表」并列）：

- 卡片列表：图标、名称、说明、「需确认」标记、参数直接内嵌展示
- 无参数显示「一键运行」，有参数显示「运行」
- 点击运行：校验必填 → 需确认的弹确认框 → 发请求 → 结果卡片出现在下方「最近运行」
- 设备离线时卡片置灰，按钮不可点
- 没有小程序时显示引导文案（告诉设备主人放哪个目录）

## 安全要求

| 要求 | 实现 |
|---|---|
| 脚本正文不出设备 | 请求体只有 `appId + params`，服务端不存脚本 |
| 防注入 | 参数走环境变量，绝不拼接 shell 命令 |
| appId 白名单 | `^[a-z0-9][a-z0-9._-]{0,63}$`，且必须在上报清单中 |
| 参数校验 | 类型、必填、枚举范围、单值 ≤ 4096 字符、参数数 ≤ 32 |
| 审计 | 每次运行写 `audit.write({ action: 'app.run', actor, deviceId, appId, params, exitCode })`，`secret` 类型参数脱敏 |
| 权限不扩散 | 不新增 scope；`read` 能看清单，`exec` 才能运行 |

## 验收标准

| # | 场景 | 期望 |
|---|---|---|
| AC-1 | 在 `apps/hello/` 放 manifest + run.ps1 | agent 上线后，`GET /apps` 返回该小程序 |
| AC-2 | 网页点「一键运行」 | 返回 exitCode 0，输出出现在结果卡片 |
| AC-3 | 带参数小程序，中文参数值 | 脚本收到正确中文（不乱码） |
| AC-4 | 缺必填参数 | 前端拦截；直接调 API 返回 `E_BAD_REQ` |
| AC-5 | 设备 presence=receive-only | 运行返回 `E_UNAVAILABLE` |
| AC-6 | 无 exec scope 的 token | 运行返回 `E_DENY` |
| AC-7 | 手机设备 | 返回 `E_UNSUPPORTED_MOBILE` |
| AC-8 | 调用不存在的 appId | 返回 `E_NOT_FOUND` |
| AC-9 | 参数值含 `& \| ; $()` | 脚本收到原文，不执行 |
| AC-10 | 删掉小程序目录后重连 | 清单里不再出现 |
| AC-11 | 审计日志 | 有 `app.run` 记录，含 appId、参数、退出码 |
| AC-12 | 设备离线查看清单 | 显示缓存清单并标记「上次在线」 |

## 测试环境部署方案

见 `design.md`「5. 测试环境部署」。
