# 技术设计：anydoor 改名与四层兼容

## 总体原则

- **新名优先、旧名回落、双写只在新位置**：所有写操作只写新路径；读操作先新后旧。
- **迁移逻辑集中在安装脚本**，CLI 内部只做读回落，不搬文件。
- shim 保持极小（≤5 行），只转发，不复制逻辑。

## 改动文件地图

| 文件 | 改动 |
|---|---|
| `skills/locallink/` → `skills/anydoor/` | git mv 整目录；SKILL.md frontmatter `name: anydoor`、正文产品名更新 |
| `skills/anydoor/scripts/ll.mjs` → `ad.mjs` | 主 CLI 改名；内部路径/env/文案更新（见下） |
| `skills/anydoor/scripts/ll.mjs` | 重写为 shim：`import('./ad.mjs')` 转发 argv |
| `server/src/skillPackager.js` | `SKILL_NAME='anydoor'`；`SKILL_FILES` 加 `scripts/ll.mjs`（shim）；PS1/SH 模板加迁移逻辑 |
| `server/src/pairPackager.js` | 打包路径 `skills/anydoor/*`；安装目标与文案同步 |
| `server/src/server.js:2248` | 自检命令文案改为 `ad.mjs doctor`（保留 ll.mjs 兼容提示） |
| `web/v2.js:109` | 引导命令路径改为 `~/.agents/skills/anydoor/scripts/ad.mjs` |
| `tests/cli-matrix-test.mjs` 等 | CLI 路径改 `skills/anydoor/scripts/ad.mjs`；e2e 产物清单断言更新 |
| `scripts/run-mock.mjs` | 引用路径更新 |
| `docs/design/pending-rename-windows-to-anydoor.md` | 补 Skill/CLI 节 |

明确不改：agent-node 全部、`server/src/agentNodePackager.js`、`pairInstallPs1.js` 的 `~/.locallink` 服务目录、deploy/、README 工程标识段。

## L1 凭证读取回落（ad.mjs）

```js
// 现状
const DEFAULT_CONFIG = path.join(os.homedir(), '.locallink', 'config.json');
const cfgPath = explicitPath || process.env.LOCALLINK_CONFIG || DEFAULT_CONFIG;

// 新
const AD = n => path.join(os.homedir(), '.anydoor', n);
const LL = n => path.join(os.homedir(), '.locallink', n);
const DEFAULT_CONFIG = fs.existsSync(AD('config.json')) ? AD('config.json')
                     : fs.existsSync(LL('config.json')) ? LL('config.json')
                     : AD('config.json');  // 都没有时报 E_NOCONFIG 用新路径文案
const cfgPath = explicitPath || process.env.ANYDOOR_CONFIG || process.env.LOCALLINK_CONFIG || DEFAULT_CONFIG;
```

- `grants.json` 同样回落读（`~/.anydoor/grants.json` → `~/.locallink/grants.json`）。
- `cacheDir` / `inboxDir` 默认值直接改 `~/.anydoor/...`，不回落（缓存可重建；inbox 走 profile 内显式配置，存量不受影响）。
- env 别名：新增 `ANYDOOR_CONFIG` / `ANYDOOR_MASTER` / `ANYDOOR_IDENTITY_PORTS` / `ANYDOOR_GRANTS_FILE`，旧 `LOCALLINK_*` 全部保留为回落。
- `User-Agent: anydoor-cli/${VERSION}`。
- `--config` 帮助文案、E_NOCONFIG 提示更新为新路径（附一句"旧 ~/.locallink 仍可读"）。

## L2 命令 shim（skills/anydoor/scripts/ll.mjs）

```js
#!/usr/bin/env node
// 兼容入口：旧名 ll.mjs 转发到 ad.mjs，长期保留
import('./ad.mjs');
```

ad.mjs 入口不依赖 import.meta.url 之外的自身路径名，转发无参数处理。

## L3 安装脚本幂等迁移（skillPackager.js 模板）

install.ps1（Windows）新增迁移段，放在拉取文件之前：

1. 若 `~/.agents/skills/locallink` 存在且 `~/.agents/skills/anydoor` 不存在 → 整目录改名（保留内容）。
2. 若 `~/.codex/skills/locallink` 或 `~/.claude/skills/locallink` 存在 → 删除，随后按现有 Junction 逻辑重建 anydoor。
3. 凭证：`~/.anydoor/config.json` 不存在且 `~/.locallink/config.json` 存在 → 复制（ACL 同收口）；随后写本次会话 token 时统一写新路径。
4. 若 `~/.locallink/grants.json` 存在且 `~/.anydoor/grants.json` 不存在 → 复制。

install.sh（macOS/Linux）同逻辑 bash 版。两段均幂等：重跑不报错、不覆盖已有新路径文件。

## L4 远程代跑迁移

不依赖 skill-setup 一次性链接（那是浏览器会话流程）。在已装机器上用现有 `ll.mjs exec` 直接执行与 L3 等价的迁移命令：

- Linux/macOS（cloudcone，agent-node）：`mv ~/.agents/skills/locallink ~/.agents/skills/anydoor && mkdir -p ~/.anydoor && cp ~/.locallink/config.json ~/.anydoor/config.json`，重跑现有安装方式刷新文件。
- Windows（my-work-cp / 大漂亮 / chemclin，C# Agent，Session 0 SYSTEM）：`%USERPROFILE%` 不是登录用户，路径写死 `C:\Users\<user>\...`，逐台确认用户名后执行；改完后由用户侧验证。

迁移后验收：`exec <设备> 'node ~/.agents/skills/anydoor/scripts/ad.mjs doctor --json'`（或写死绝对路径）返回 ok，`devices --json` deviceId 不变。

## 兼容性风险

| 风险 | 缓解 |
|---|---|
| 旧版 SKILL.md 里的 ll.mjs 路径在迁移后仍指向 shim | shim 长期保留，路径不变可执行 |
| 双 token（安装脚本重写 config） | 会话 token 与设备绑定逻辑不变；迁移机器可跳过重写（模板迁移段优先复制旧凭证，仅在无旧凭证时写会话 token） |
| e2e 断言旧产物名 | 同步更新 `pairPackager` / `skillPackager` 断言 |
| 三处技能目录不同步 | Junction 逻辑不变；迁移机器用 codex-skill-3way-mirror 思路 md5 抽查 |
