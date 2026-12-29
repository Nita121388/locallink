# 执行计划：anydoor 改名

前置：`task.py start` 后执行。每步后跑对应验证；出错回滚 = git 还原（所有改动在单分支单 commit 前可整体 revert）。

## 阶段 1：仓库改名与 CLI 兼容（本地可全验证）

- [ ] 1.1 `git mv skills/locallink skills/anydoor`；`git mv skills/anydoor/scripts/ll.mjs skills/anydoor/scripts/ad.mjs`
- [ ] 1.2 ad.mjs 内部：DEFAULT_CONFIG 回落链、grants 回落、cache/inbox 默认新路径、env 别名 ANYDOOR_*（旧 LOCALLINK_* 保留回落）、User-Agent、帮助与错误文案
- [ ] 1.3 新建 `skills/anydoor/scripts/ll.mjs` shim（import 转发）
- [ ] 1.4 SKILL.md：frontmatter `name: anydoor`、正文命令示例改 ad.mjs（注明 ll.mjs 仍可用）、产品名文案
- [ ] 1.5 本机冒烟：`node skills/anydoor/scripts/ad.mjs doctor --json`（回落旧 ~/.locallink 凭证）、`node skills/anydoor/scripts/ll.mjs doctor --json`
- 验证：`node skills/anydoor/scripts/ad.mjs devices --json` 与改名前行为一致

## 阶段 2：服务端打包与安装脚本

- [ ] 2.1 `server/src/skillPackager.js`：SKILL_NAME、SKILL_FILES（4 文件含 shim）、install.ps1/install.sh 模板加 L3 幂等迁移段、凭证写 `~/.anydoor`（迁移段优先复制旧凭证）
- [ ] 2.2 `server/src/pairPackager.js`：打包路径 `skills/anydoor/*`、安装目标与文案
- [ ] 2.3 `server/src/server.js:2248`、`web/v2.js:109` 文案与路径
- [ ] 2.4 `scripts/run-mock.mjs` 引用更新
- 验证：`node scripts/run-mock.mjs` 起 mock，走 skill-setup 链接，install.sh 安装到隔离 HOME（`HOME=tmp/mock-home bash install.sh`），断言 anydoor 目录 + 凭证新路径 + 无旧 Junction 残留；重复跑一次断言幂等

## 阶段 3：测试更新

- [ ] 3.1 `tests/cli-matrix-test.mjs`：CLI 常量路径 → ad.mjs
- [ ] 3.2 `tests/e2e-test.mjs`：SKILL_FILES 断言（含 shim）、zip 产物清单、测试 13 描述
- [ ] 3.3 其余引用 grep 清零：`rg -n "skills/locallink|scripts/ll\.mjs" tests/ scripts/ server/ web/ --glob '!node_modules'` 仅允许命中"兼容说明文案"
- 验证：`node tests/cli-matrix-test.mjs && node tests/local-cli-test.mjs && node tests/token-cli-test.mjs && node tests/grants-cli-test.mjs && node tests/networks-cli-test.mjs && node tests/label-history-test.mjs`（矩阵 7 项 + mock e2e 视环境）

## 阶段 4：部署服务器 + 生成安装链接

- [ ] 4.1 cloudcone 服务器更新部署（参考 `deploy/deploy-cloudcone.sh` 或现有更新流程）
- [ ] 4.2 验证线上 skill-setup 页面命令为新路径

## 阶段 5：远程代跑迁移（L4）

- [ ] 5.1 cloudcone（agent-node）：exec 执行 mv + cp 凭证 → `doctor --json` 验证
- [ ] 5.2 Windows 3 台（my-work-cp / 大漂亮 / chemclin）：逐台确认登录用户名 → exec 写死 `C:\Users\<user>` 路径迁移（搬目录、复制凭证）→ doctor 验证
- [ ] 5.3 `devices --json` 确认 4 台在线、deviceId 不变
- 回滚点：每台迁移前记录原目录状态；失败则还原目录名 + 删新凭证

## 阶段 6：收尾

- [ ] 6.1 `docs/design/pending-rename-windows-to-anydoor.md` 补 Skill/CLI 节（链接本任务）
- [ ] 6.2 README 工程标识段补一行：Skill/CLI 已改 anydoor，ll.mjs 与 ~/.locallink 读回落保留
- [ ] 6.3 trellis-check 全量检查 → spec 更新（若有可沉淀契约）→ commit

## 验证命令汇总

```bash
node skills/anydoor/scripts/ad.mjs doctor --json
node skills/anydoor/scripts/ll.mjs doctor --json
node tests/cli-matrix-test.mjs
node tests/local-cli-test.mjs
node tests/token-cli-test.mjs
node tests/grants-cli-test.mjs
node tests/networks-cli-test.mjs
node tests/label-history-test.mjs
rg -n "skills/locallink|scripts/ll\.mjs" tests/ scripts/ server/ web/
```
