# 打包机小程序落地补丁：FTP 凭据路径 + 上传免交互

人在家、连不上公司内网也能完成的部分，全部在这里。**不含任何远程操作**，只产出补丁脚本和本地测试。

## 一、两个要解决的问题

| # | 问题 | 现象 |
|---|---|---|
| 1 | `UploadPackageToFtp.ps1` 用 `$env:APPDATA` 找 FTP 密码 | 人工跑（Administrator）能找到；AnyDoor 跑（SYSTEM）找不到 → 卡在「请输入密码」 |
| 2 | 上传过程要人按键（选目标、是否覆盖） | 远程调用时无人应答 → 卡死或超时 |

实测确认：**SYSTEM 能读** `C:\Users\Administrator\AppData\Roaming\LiCA500\FtpCredentials.json`（574 字节）。问题不是权限，是脚本用 `$env:APPDATA` 拼路径，指向了 SYSTEM 自己的空目录。

## 二、补丁清单

| 补丁脚本 | 目标文件 | 改什么 |
|---|---|---|
| `apply-credential-path.ps1` | `deploy\UploadPackageToFtp.ps1` | 替换 `Get-CredentialStorePath`：先读固定路径，读不到才回落 `%APPDATA%` |
| `apply-upload-stdin.ps1` | `deploy\ChemClin.LICA500.Package.Build.bat` | 上传调用改成「答案文件 + stdin 重定向」，自动回答「选目标=1」和「是否覆盖」 |

两个补丁都支持：`-DryRun`（只看不改）、`-Rollback`（回滚）、自动备份、幂等（重复跑是 no-op）、失败即不动文件。

## 三、落地顺序（回公司后）

```bat
cd /d "C:\Users\Administrator\Desktop\LiCA500\deploy"

:: 0. 先备份两份原件到 SVN 之外
mkdir backup-20261211 2>nul
copy /y UploadPackageToFtp.ps1 backup-20261211\
copy /y ChemClin.LICA500.Package.Build.bat backup-20261211\

:: 1. 补丁一：凭据路径（先看，再改）
powershell -NoProfile -ExecutionPolicy Bypass -File apply-credential-path.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File apply-credential-path.ps1

:: 2. 补丁二：上传免交互
powershell -NoProfile -ExecutionPolicy Bypass -File apply-upload-stdin.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File apply-upload-stdin.ps1

:: 3. 审改动
svn diff UploadPackageToFtp.ps1
svn diff ChemClin.LICA500.Package.Build.bat

:: 4. 不满意任一补丁就单独回滚
powershell -NoProfile -ExecutionPolicy Bypass -File apply-credential-path.ps1 -Rollback
powershell -NoProfile -ExecutionPolicy Bypass -File apply-upload-stdin.ps1 -Rollback
```

`svn revert` 也能回滚（两个文件都是版本化且干净的），但 `svn revert` 会丢掉整个文件的本地改动，所以先备份再动手。

## 四、环境变量契约（小程序 manifest 映射到这里）

| 环境变量 | 取值 | 含义 | 小程序参数 |
|---|---|---|---|
| `LICA500_AUTOBUILD` | `1` | 打开非交互模式（已落地） | 固定 |
| `LICA500_RELEASE_DATE` | `yyyy-MM-dd` | 发布日期，缺省今天（已落地） | `date` |
| `LICA500_VERSION_DESC` | 文本 | 版本描述，缺省保留现值（已落地） | `desc` |
| `LICA500_UPLOAD_FTP` | `1` | 打包完上传 FTP（已落地） | `upload` |
| `LICA500_FTP_OVERWRITE` | `1` | 远程同名文件覆盖；缺省跳过（本补丁新增） | `ftpOverwrite` |
| — | — | FTP 密码**不经过任何参数**，由设备本机凭据文件提供 | 无 |

## 五、本地测试（不需要打包机）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File test-credential-path.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File test-upload-stdin.ps1
```

覆盖内容：

| 测试 | 断言数 | 内容 |
|---|---|---|
| `test-credential-path.ps1` | 21 | 路径解析 4 种情形 + 补丁机制（干跑/注入/他函数不受影响/语法/重复跑/回滚/边界拒绝） |
| `test-upload-stdin.ps1` | 20 | stdin 喂答案机制 3 种情形 + bat 补丁机制（ASCII/LF/幂等/回滚/拒绝错配） |

临时目录落在 `<仓库根>\tmp\`，测完自动删除，不写系统临时目录。

## 六、踩过的坑（已修复，留作记录）

| 坑 | 后果 | 处理 |
|---|---|---|
| cmd 管道里 `!VAR!` 不展开 | `echo !FTP_OVERWRITE!` 原样输出，答案错误 | 改用答案文件 + `< 重定向`，与 GetSVN 一致 |
| `echo 1 & echo N` 带尾随空格 | 目标编号变成 `"1 "` | 用文件写行，且在 ps1 侧已有 `.Trim()` |
| 大括号扫描器不认 `#` 注释里的撇号 | `machine's` 被当成字符串开始 → 扫描越界 | 扫描器增加行注释/块注释跳过 |
| ps1 含中文且无 BOM | PS 5.1 按 ANSI 解码 → 乱码/语法错 | 所有交付 .ps1 纯 ASCII（校验 0 个非 ASCII 字节） |
| 补丁二次执行重复插入注释 | 文件越跑越大 | 替换锚点从 `function` 开始，且复用原文件尾部空白 |

## 七、还没做、需要你决定

1. **真实上传验证**：会往 FTP `26年主线` 目录真写一个包，需要你在场确认
2. **第 5 步整包打包验证**：`LICA500_AUTOBUILD=1` 全流程跑一次（约 5–15 分钟）
3. **提交 SVN**：两个补丁落地后由你审、你提交，我不碰 commit
