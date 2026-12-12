# 执行计划：12-12-ca-install-ai-handoff

## 顺序（先后依赖）

先做**服务端权威来源**（`/ca.crt`、脚本分发），再做脚本（可直连本地文件独立测试），最后接前端与文档。每一步都留下可执行验证命令。

## Step 1 — 后端 CA 分发（backend）

- [ ] 1.1 新建 `server/src/caDistributor.js`
  - `readCaCert()`：从 `dirname(config.tls.certPath)/ca.crt` 读 PEM；`{ pem, sha256, subject, notAfter }`；缺失返回 `null`
  - `readScript('ps1'|'sh')`：从 `REPO_ROOT/deploy/install-ca.<ext>` 读；缺失返回 `null`
  - 统一 `sha256` 为**小写无冒号 hex**（与 `lib.sh cert_fp` 对齐，避免大小写导致比对失败）
- [ ] 1.2 `server/src/server.js` 挂 3 个无鉴权 GET 路由：`/ca.crt`、`/ca/install-ca.ps1`、`/ca/install-ca.sh`；全部 `Cache-Control: no-store`；缺失 404 + `code/msg`
- [ ] 1.3 在 `server/src/audit.js` 不新增审计（公开只读，无状态变化）——在代码注释里写明「刻意不审计」

**验证**
```
node -e "import('./server/src/caDistributor.js').then(m=>console.log(m.readCaCert()?.subject))"
curl -sk https://127.0.0.1:<port>/ca.crt | openssl x509 -noout -fingerprint -sha256
curl -sk -o /dev/null -w '%{http_code}\n' https://127.0.0.1:<port>/ca/install-ca.ps1
# 断言：/ca.crt 指纹 == openssl x509 -in certs/ca.crt 计算的指纹
```

## Step 2 — Windows 脚本（backend/deploy）

- [ ] 2.1 `deploy/install-ca.ps1`：自提权骨架复制 `install-agent.ps1` 的模式（`Start-Process -Verb RunAs -Wait` + `$LASTEXITCODE` 透传）
- [ ] 2.2 六阶段实现：提权 → 取 CA → 指纹校验 → CustomRootTrust 链证明 → 写 `LocalMachine\Root` → 复验 + curl 结论
- [ ] 2.3 `Emit-Handoff`：拼交接块（格式见 design §3）、落盘 `%TEMP%\locallink-ca-report-<ts>.txt`、`Set-Clipboard` 失败回退 `clip.exe`、都失败则打印可复制文本
- [ ] 2.4 退出码：`0` 成功/已存在，`2` 需人工介入，`3` CA 不匹配，`4` CA 未签发当前证书
- [ ] 2.5 代码注释标明"禁止 `certutil -user -addstore Root`"及实测原因

**验证（本机已装 CA，先覆盖已存在分支；再在干净状态验证安装分支）**
```
powershell -File deploy/install-ca.ps1 -Check        # 期望 ALREADY_PRESENT, exit 0
# 卸载后重装：certutil -delstore Root <thumbprint>  → 再跑，期望 ADDED + 复验 200
# 装错 CA：拿仓库里 AB:BB… 那份当 -CaFile  → 期望 E_CA_NOT_ISSUER / exit 3 或 4，且未写入
```

## Step 3 — macOS/Linux 脚本

- [ ] 3.1 `deploy/install-ca.sh`：参数解析 + 平台分支（brew/macOS、apt/dnf/yum）+ `openssl verify -CAfile` 链证明 + `curl -fsS <url>/api/server/info` 复验（不加 `-k`）
- [ ] 3.2 同构交接块（纯文本，无颜色转义污染报告）
- [ ] 3.3 无 sudo/非 TTY：打印单行待执行命令 + 交接块，退出码 2

**验证**
```
bash deploy/install-ca.sh --check --url https://door.break.ccwu.cc   # 在 VPS 上跑
bash -n deploy/install-ca.sh                                         # 语法
docker run --rm -v $PWD:/w debian:stable bash -c 'apt-get update -qq && apt-get install -y -qq ca-certificates curl openssl && bash /w/deploy/install-ca.sh --check --url https://door.break.ccwu.cc'
```

## Step 4 — 前端入口（frontend）

- [ ] 4.1 新建 `web/caTrust.js`：`export function openCaTrustDialog({ baseUrl, caSha256 })`
  - 平台标签页（UA 预选）+ 每平台命令文本
  - 「复制交给 AI」→ 生成交接包 → `navigator.clipboard` → `execCommand` → `<textarea>` 三档回退
  - 「下载 CA 证书」→ `/ca.crt`
  - 折叠「常见失败原因」四条
- [ ] 4.2 `web/app.js` ⚙️ 菜单加一行「🔐 让本机信任证书」，`onclick` 动态 `import('./caTrust.js')`
- [ ] 4.3 复用既有 `el()` 与 `.modal-tabs` 样式；无内联样式，无新依赖

**验证**
```
node --check web/caTrust.js   # ESM 语法（用 node --input-type=module 或 esbuild --loader 视既有脚本而定）
# 浏览器实测（Chrome headless 或手动）：菜单出现入口 → 弹窗打开 → 复制内容含 目标地址/指纹/命令/报告路径
```

## Step 5 — 文档

- [ ] 5.1 `deploy/README.md`：把「浏览器证书警告」那条改写成「交给 AI / 跑脚本」两档；补四类坑表格与判定命令
- [ ] 5.2 仓库根 `README.md` 的 `deploy/` 目录表补 `install-ca.ps1` / `install-ca.sh`
- [ ] 5.3 文档里每个命令实跑一遍，贴真实输出片段（不贴预期输出）

## Step 6 — 收尾

- [ ] 6.1 清理 `tmp/`（door-ca.crt、install-ca.ps1、ca-install.log、verify 脚本等）
- [ ] 6.2 spec 更新：把「内部 CA 信任四类坑 + 权威来源原则」写进 `.trellis/spec/backend/`（部署/运维相关知识）
- [ ] 6.3 提交（单一 commit，中文 message，符合既有 `feat(deploy):`/`feat(web):` 风格）

## 检查门（每步结束都跑）

- `npm test`（若存在）与既有 lint 脚本
- 新增端点三连：`/ca.crt`、`/ca/install-ca.ps1`、`/ca/install-ca.sh` 的 200 / 404 两态
- 脚本幂等：连续跑两次，第二次必须 `ALREADY_PRESENT` 且无副作用

## 回滚点

| 点 | 回滚动作 |
|---|---|
| Step 1 后 | 删 `caDistributor.js` + 3 条路由 |
| Step 4 后 | 删 `caTrust.js` + 菜单行 |
| 任意时刻 | `git checkout -- <file>` 单文件回退；无数据/配置迁移需要撤销 |
| 已装的 CA | `certutil -delstore Root <thumbprint>`（脚本末尾会打印该命令） |
