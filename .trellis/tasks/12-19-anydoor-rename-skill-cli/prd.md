# Skill/CLI 改名 anydoor + 四层兼容层 + 逐台迁移

## 背景

产品名已统一为 AnyDoor（任意门），但 AI Skill 与 CLI 仍是旧工程名：
Skill 目录 `~/.agents/skills/locallink`、CLI 文件 `ll.mjs`、凭证 `~/.locallink/config.json`。

用户决策（2026-12-19，页面 D 决策点）：
**改名 anydoor + 四层兼容层（一次点击，长期双路径）**，放弃"保持 locallink 只改文案"方案。

## 目标

1. 仓库内 Skill 改名 `skills/anydoor/`，主 CLI `ad.mjs`，旧 `ll.mjs` 保留为转发 shim。
2. 已安装机器上用户无感知或一次点击完成迁移，不出现 E_NOCONFIG、不丢凭证。
3. 远程可执行（exec）的在线设备由 agent 代跑迁移，无需用户参与。

## 四层兼容层（需求层面）

| 层 | 用户价值 |
|---|---|
| L1 凭证读取 | 新 CLI 先读 `~/.anydoor/config.json`，缺失回落 `~/.locallink/config.json`，不掉线 |
| L2 命令入口 | `ll.mjs` shim 转发到 `ad.mjs`，旧笔记/肌肉记忆继续可用 |
| L3 安装脚本 | install.ps1/install.sh 自带幂等迁移：搬旧 Skill 目录、重建 Junction、复制凭证 |
| L4 远程代跑 | 4 台在线 exec 设备用 `ll.mjs exec` 逐台迁移 |

## 非目标

| 不做 | 原因 |
|---|---|
| agent-node / C# Agent 配置目录改名（`~/.locallink` 服务侧） | 服务端数据迁移风险大，单独任务（已有 pending-rename-windows-to-anydoor.md） |
| 仓库名 / npm 包名 / API 路径 / localStorage 键 | 已有决策：保持 locallink |
| 手机设备（爱思考的章鱼）迁移 | 只收文本，需等小程序/人工通道 |
| 强制删除所有旧路径 | 双路径长期共存是既定代价 |

## 验收标准

- [ ] `skills/anydoor/scripts/ad.mjs doctor --json` 在无 `~/.anydoor` 时回落旧凭证并正常工作（本机实测）。
- [ ] `skills/anydoor/scripts/ll.mjs <任意子命令>` 与 `ad.mjs` 行为一致（shim 转发）。
- [ ] 全量测试绿：`node tests/cli-matrix-test.mjs`、`node tests/e2e-test.mjs`（含 skill 分发断言更新后）。
- [ ] install.ps1 / install.sh 模板：在"已有旧 locallink 安装"的模拟目录上重跑，Skill 落 `~/.agents/skills/anydoor`、凭证落 `~/.anydoor/config.json`、旧 `~/.codex/skills/locallink` Junction 被替换为 anydoor，且幂等可重跑。
- [ ] 网页 skill-setup 页展示的命令与路径均为新名。
- [ ] 至少 1 台真实在线设备完成远程迁移并 `devices --json` 确认在线、deviceId 不变。
- [ ] `pending-rename-windows-to-anydoor.md` 补"Skill/CLI 改名"一节并链接本任务。

## 迁移范围（已安装机器）

家网 9 台设备：在线且有 exec 的 4 台（cloudcone、my-work-cp、大漂亮、chemclin）由 agent 代跑；其余上线后由用户重跑安装链接（一次点击）。
