# 内部 CA 一键安装 + 失败即交接给 AI

## 背景（2026-12-12 实测，非推断）

在两台 Windows 上尝试让浏览器信任内部 CA `LocalLink Internal Root CA`，四条路径全部失败或半失败，失败信息对用户毫无指向性：

| # | 现象 | 实证 |
|---|---|---|
| 1 | 非管理员执行 `certutil -addstore -f Root ca.crt` | `0x80070005 ERROR_ACCESS_DENIED`（"使用选择的选项需要管理员权限"） |
| 2 | `certutil -user -addstore -f Root ca.crt` | 本机**挂死不返回**且什么都没写入；chemclin 上直接 `0x80070032 ERROR_NOT_SUPPORTED` |
| 3 | 装了仓库里的 `server/certs/ca.crt` 仍然不受信 | 仓库 CA 指纹 `AB:BB:A6:56…` ≠ VPS 实际签发者 `C0:94:11:6A…`（两套独立 CA，部署时各生成一份） |
| 4 | 信任通了 `curl` 还报错 | `CRYPT_E_NO_REVOCATION_CHECK`——内部 CA 无 CRL/OCSP；浏览器 soft-fail 正常，`curl` 需 `--ssl-no-revoke` |

用户诉求（原话概括）：
- 安装不该让用户自己去执行命令，而是**复制一段信息交给 AI 处理**；
- 安装**失败后**也要有明确处理动作——同样是把相关信息复制交给 AI。

## 目标

1. **用户不敲命令**：提供自提权的一键安装脚本（Windows 双击/UAC 一次点击；macOS、Linux 走 sudo 提示），用户全程不接触命令行。
2. **安装过程自带体检**：能识别上面四类坑（未提权、装错 CA、吊销告警、`-user` 死路），并在失败时给出成因判断而非原始错误码。
3. **失败即交接**：任何一步失败都产出一段可整段复制的「AI 交接块」，并落盘成文件打印绝对路径；块内含 AI 复现和接手所需的一切（环境、指纹、存储现状、链验证、实测结果、已尝试命令、已排除项）。
4. **安装时也支持交接**：不限于失败——用户可以选择"我不自己装，复制给 AI"，Web 界面提供一键复制入口。
5. **CA 来源权威**：脚本与交接块拿到的是**当前实际在服务的那张 CA**，而不是仓库里可能过期/装错的副本（防坑 3）。

## 非目标

- 不改 CA 生成逻辑（`deploy/gen-certs.sh` / `.ps1` 的 SAN 策略不在本次范围）。
- 不做 CRL/OCSP 发布（坑 4 只在交接块与文档中说明 `--ssl-no-revoke` 的适用边界）。
- 不引入新的第三方依赖（脚本只用 PowerShell 自带能力 / POSIX 常用命令 + openssl）。

## 交付物

| 交付物 | 说明 |
|---|---|
| `deploy/install-ca.ps1` | Windows 自提权安装/校验脚本；幂等；`-Report` 输出交接块；失败自动复制到剪贴板 |
| `deploy/install-ca.sh` | macOS / Linux 版本（macOS 写入钥匙串或 `security add-trusted-cert`，Linux 写 `/usr/local/share/ca-certificates` + `update-ca-certificates`） |
| `GET /ca.crt` | 服务端公开端点，返回**当前生效**的 CA 证书（PEM），供脚本与人工下载 |
| `GET /ca/install-ca.ps1`、`GET /ca/install-ca.sh` | 服务端公开分发上述脚本（内容与 `deploy/` 同源，避免"取到的脚本和实际仓库不一致"） |
| Web ⚙️ 菜单入口 | 「🔐 让本机信任证书」→ 弹窗：平台标签页命令、CA 指纹、**复制交给 AI** 按钮、失败处理说明 |
| `deploy/README.md` | 把"手动导入根证书"整段改写为"交给 AI / 跑脚本"，并列出四类坑与判定方法 |
| 交接块格式 | 统一 fenced block，首行固定 `# LocalLink CA 交接包`，便于 AI 识别 |

## 验收标准

### 脚本行为（Windows，必须实测）

1. 非提权启动 → 自动 UAC 提权并继续；提权失败时输出交接块并给出"复制给 AI"提示。
2. 已安装 → 报 `ALREADY_PRESENT`，不重复写入，退出码 0。
3. 未安装 → 写入 `LocalMachine\Root`，随后**链构建成功 + 真实 HTTPS 请求成功**，退出码 0。
4. 传入与服务器实测指纹不一致的 CA → 判定为"装错 CA"并拒绝（或明确告警 + 交接块），退出码非 0。
5. 任意失败 → 存在落盘报告文件，路径被打印；报告可独立交给 AI 复现（不需要用户补充任何信息）。
6. 不使用 `certutil -user -addstore Root` 这条死路（代码内注明原因）。

### 服务端

7. `/ca.crt` 返回的证书与 `ServerHello` 实际下发证书链的签发者一致（可用 `openssl verify` 断言）。
8. 三个新端点均**无需登录**，且不泄露除 CA 公钥材料与脚本外的任何配置。
9. 不存在 `certs/ca.crt` 时端点返回 404 + 可读原因，不 500。

### 前端

10. ⚙️ 菜单出现入口；弹窗按 UA 默认选中当前平台标签页，可手动切换。
11. "复制交给 AI"写入剪贴板的内容包含：目标地址、CA 指纹、对应平台的获取与执行命令、失败后报告路径、给 AI 的一句话任务说明。
12. 剪贴板 API 不可用（非安全上下文/权限拒绝）时回退到"显示可选中的文本框"，不静默失败。
13. 弹窗包含坑 3、坑 4 的说明，避免用户装错或误判 `curl` 失败。

### 通用

14. 不新增 lint/type 错误；现有测试与 `npm` 脚本仍通过。
15. 文档描述的每个命令都实际跑过（至少 Windows 全流程 + 一个 Linux 容器内 `--dry-run`）。
