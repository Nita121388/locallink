# Journal - nita (Part 1)

> AI development session journal
> Started: 2026-12-10

---

## 2026-12-11 设备小程序设计 + 打包机 FTP 凭据排障 + 配置部署体检

**产出**（全部未提交，等审）：
- `docs/prototypes/device-apps-20261211.html`：设备小程序三方案原型（A 视图页 / B 输入模式 / C 小程序台），复用真实 `web/style.css`，配置驱动（manifest + showIf 条件参数 + 运行次数）
- `docs/design/2026-12-11-ftp-credential-path/`：打包机 FTP 凭据路径补丁 + 上传免交互补丁 + 41 项本地测试（21+20 全绿）
- `docs/design/2026-12-11-配置与部署技术债.md`：配置/打包/部署三条链体检清单

**已落地到公司打包机（未提交 SVN，提交权在 nita）**：
- `deploy/ChemClin.LICA500.Package.Build.bat` 加非交互开关（`LICA500_AUTOBUILD` 等 5 个环境变量），+80/−22 行，保持纯 ASCII + LF

**关键教训**：
- 中文 Windows 下给 cmd 执行的文件必须纯 ASCII，ps1 含中文必须带 BOM
- cmd 管道里 `!VAR!` 不展开，要用答案文件 + `<` 重定向
- `echo 1 & echo N` 会带尾随空格
- AnyDoor 服务以 LocalSystem 运行，用户 profile 与交互登录账号不同（`%APPDATA%` 不同），因此凭据类文件必须用固定路径或公共目录

**待办**：真实上传验证、整包打包验证、SVN 提交、设备小程序正式实现（服务端 `/apps` 接口 + Agent 扫描上报 + 前端视图）


## 2026-12-12 设备路径浏览落地 + 双任务提交拆分

**产出（commit 6a237a6 / 1559158）**：
- `feat(apps)`：12-12-device-apps 全部工作区改动按 hunk 拆分单独提交（任务仍 in_progress 待评审）
- `feat(browse)`：file.roots RPC（agent-node + C# 双端）+ GET /file-roots + 网页「📁 位置」下拉/⬆ 上一级 + `ll roots`；agent-node `_fileList` 异步化（大目录不再卡心跳）
- spec：backend/directory-structure.md 新增「被控端 RPC 双端一致性」节（含 C# SpecialFolder 魔法数字坑）

**关键教训**：
- 双任务混在同一工作区共享 5 个文件：`git diff` 按 hunk 分类生成 patch → `git apply --cached apps.patch` 先提交 → 剩余 diff 与 browse.patch 内容逐字一致（仅 @@ 旧行号偏移）才放行
- C# `Environment.GetFolderPath((SpecialFolder)54)` 在 .NET Framework 命中 CommonPictures 而非 Downloads，未知 GUID 必须 P/Invoke SHGetKnownFolderPath
- e2e（C# exe）与 personal-e2e（agent-node）必须各留断言：本次 C# 漏白名单条目就是只有单端断言漏掉的
- 质检发现「E_INTERNAL 兜底无法区分旧 agent 与真 bug」——设计折衷，用日志观察兜底命中频率再决定是否细分错误码

## 2026-12-12 夜 · 测试马拉松启动

- 任务 12-13-full-test-marathon（in_progress）；工件：BRIEF/PRINCIPLES/coverage-matrix/decisions/PROGRESS/SUPERVISOR + findings/ + scripts/
- 拉起两块（deepseek/deepseek-v4.1-flash）：马拉松块 c2e92cbd（干活的接手代理）+ 监督块 b29cbf24（15 分钟心跳，卡死→唤醒→按 BRIEF 重建）
- 测试资源：本机 mock（破坏性测试唯一许可）+ 100.110.167.25 家用服务端（只读）
- 已提交推送：6a237a6 feat(apps) / 1559158 feat(browse) / 89eb93b docs / ca6b1b5 chore(task)

## 2026-12-13 06:15 · cloudcone 更新部署

- 目标 yuzifq（door.break.ccwu.cc，SSH root 密钥可用；非 git checkout，rsync/tar 部署）
- 只更代码（HEAD 74f48b4）不动 config/certs/data/logs，避开 FORCE_INIT 轮换 Token 的破坏性路径
- 验证：443/200、新 UI 上线、设备重连、ll roots OK
- 沉淀 F-DEPLOY-01（deploy-cloudcone.sh 缺 --update 模式）给测试马拉松修复

## 2026-12-13 16:09 · chemclin 并入家里的设备网

- 用户看到的「不在线」= 它从未加入家里网（audit 里查无此机），不是掉线；chemclin 跑的是自己的独立 AnyDoor(100.110.167.25:8100)
- 处置：家里 config 手工登记设备（无 credentials.json，add-device 不适用）+ chemclin 第二套 agent（identityPort 8138）+ 计划任务 AnyDoorHome-Agent（SYSTEM/AtStartup）
- 验证：ll devices → chemclin [online] ip=114.240.161.62；家网 2/7 → 3/8
