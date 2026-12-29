import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SERVER_ROOT } from './config.js';
import { buildPsBootPinStatements, buildPsDotNetPrecheckBlock, buildPsTlsHelpersBlock } from './installerCommon.js';
import { getRuntimePackages } from './runtimeDistributor.js';

// 纯 Node 零依赖无压缩 ZIP 打包器（Standard Store method 0，100% 兼容 Windows 原生资源管理器）
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * ZIP 里的 DOS 日期/时间字段不能为 0（否则是「1980-00-00」非法值）：
 * 部分 .NET（如 Windows Server 2025 的 4.8.1）在解压回写时间时会抛错，
 * 表现为 Expand-Archive 静默解出 0 个文件（实测 GitHub windows-latest）。
 */
export function dosDateTime(date = new Date('2026-01-01T00:00:00Z')) {
  const d = date instanceof Date ? date : new Date(date);
  const year = Math.max(1980, d.getUTCFullYear());
  const dosDate = ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  const dosTime = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2);
  return { dosDate, dosTime };
}

export function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const crc = crc32(dataBuf);
    const size = dataBuf.length;
    const { dosDate, dosTime } = dosDateTime(new Date());
    const flags = 0x0800; // UTF-8 文件名标志位

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(0, 8); // 存储（无压缩）
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(0, 10); // 存储（无压缩）
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

export function getAgentExePath() {
  const projectRoot = path.resolve(SERVER_ROOT, '..');
  return path.join(projectRoot, 'agent', 'bin', 'AnyDoorAgent.exe');
}

/**
 * 默认安装目录（2026-12-08 改）：统一使用 %LOCALAPPDATA%\AnyDoor，
 * 避免写死 C:\LocalLink 或开发机路径，且可在设置菜单的弹窗里随时查看、复制或修改。
 */
export const DEFAULT_INSTALL_DIR = '%LOCALAPPDATA%\\AnyDoor';

const KNOWN_WIN_ENV_PREFIX = /^%(LOCALAPPDATA|APPDATA|USERPROFILE|PROGRAMDATA)%\\([^\\].*)$/i;

/**
 * 校验并归一化安装目录。
 * 接受 Windows 盘符绝对路径（如 C:\LocalLink）或常见 Windows 环境变量路径（如 %LOCALAPPDATA%\AnyDoor），
 * 拒绝一切会被拼进 PowerShell 脚本的元字符。
 */
export function normalizeInstallDir(input, fallback = DEFAULT_INSTALL_DIR) {
  const raw = String(input == null ? '' : input)
    .trim()
    .replace(/^["']+|["']+$/g, '');
  if (!raw) return fallback;
  const p = raw.replace(/\//g, '\\').replace(/\\+$/, '');
  const envMatch = p.match(KNOWN_WIN_ENV_PREFIX);
  const normalized = envMatch ? `%${envMatch[1].toUpperCase()}%\\${envMatch[2]}` : p;
  if (!envMatch && !/^[A-Za-z]:\\[^\\]/.test(normalized)) {
    throw new Error('安装目录必须是 Windows 绝对路径（如 C:\\LocalLink）或 %LOCALAPPDATA%\\AnyDoor');
  }
  if (!envMatch && normalized.includes('%')) {
    throw new Error('仅支持 %LOCALAPPDATA%、%APPDATA%、%USERPROFILE%、%PROGRAMDATA% 环境变量前缀');
  }
  if (/["'`$;&|<>*?\r\n\t]/.test(normalized)) {
    throw new Error('安装目录不能包含引号、$、通配符等特殊字符');
  }
  if (/\.\.(\\|$)/.test(normalized)) throw new Error('安装目录不能包含 ..');
  if (normalized.length > 100) throw new Error('安装目录太长（超过 100 字符）');
  if (/\\(CON|PRN|AUX|NUL|COM\d|LPT\d)(\\|$)/i.test(normalized)) throw new Error('安装目录含 Windows 保留名');
  return normalized;
}

export function computeServerCertSha256(certPath) {
  const pem = fs.readFileSync(certPath, 'utf8');
  const x509 = new crypto.X509Certificate(pem);
  return x509.fingerprint256.replace(/:/g, '').toLowerCase();
}

export function buildAgentConfigObject({
  config,
  deviceId,
  deviceToken,
  installBaseDir = DEFAULT_INSTALL_DIR,
}) {
  const certSha256 = computeServerCertSha256(config.tls.certPath);
  const wssUrl = config.publicBaseUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:') + '/agent';
  const normalizedBase = normalizeInstallDir(installBaseDir);

  return {
    certSha256,
    normalizedBase,
    agentConfig: {
      serverWssUrl: wssUrl,
      deviceId,
      deviceToken,
      pinnedCertSha256: [certSha256],
      inboxDir: `${normalizedBase}\\inbox`,
      allowedRoots: ['*'],
      logsDir: `${normalizedBase}\\logs`,
      maxConcurrentTransfers: 3,
    },
  };
}

const withBom = (str) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(str, 'utf8')]);

// .cmd 必须是纯 ASCII：Node 的 'ascii' 编码会把非 ASCII 字符高位截断，
// 导致中文字符串被写坏后引发 PowerShell TerminatorExpectedAtEndOfString 解析错误（2026-12-03 实测）。
function assertAscii(text, what) {
  const bad = [...text].find((ch) => ch.charCodeAt(0) > 0x7f);
  if (bad) {
    throw new Error(`${what} 含非 ASCII 字符 ${JSON.stringify(bad)}：.cmd 必须纯 ASCII，中文提示请放在 .ps1 里`);
  }
  return text;
}

export function buildAgentInstallZip({
  config,
  deviceId,
  deviceToken,
  label,
  installBaseDir = DEFAULT_INSTALL_DIR,
}) {
  const projectRoot = path.resolve(SERVER_ROOT, '..');
  const agentExePath = getAgentExePath();
  const installPs1Path = path.join(projectRoot, 'deploy', 'install-agent.ps1');
  const uninstallPs1Path = path.join(projectRoot, 'deploy', 'uninstall-agent.ps1');

  if (!fs.existsSync(agentExePath)) {
    throw new Error(`未找到编译好的被控端程序: ${agentExePath}（请先在 Windows 编译 agent/build.ps1）`);
  }

  const { certSha256, normalizedBase, agentConfig } = buildAgentConfigObject({
    config,
    deviceId,
    deviceToken,
    installBaseDir,
  });

  const installPs1 = fs.readFileSync(installPs1Path, 'utf8');
  const uninstallPs1 = fs.readFileSync(uninstallPs1Path, 'utf8');

  const installBat = [
    '@echo off',
    `powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" -BaseDir "${normalizedBase}"`,
    '',
  ].join('\r\n');

  const uninstallBat = [
    '@echo off',
    `powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1" -BaseDir "${normalizedBase}"`,
    '',
  ].join('\r\n');

  const readmeTxt = [
    `LocalLink 被控端免配置一键安装包（设备: ${label}）`,
    '================================================',
    '',
    '安装步骤（全程无需编辑任何配置）：',
    '  1. 将本压缩包完整解压到任意目录；',
    '  2. 直接双击运行「一键安装.bat」（若弹出管理员确认框点“是”）；',
    '  3. 等待约 5 秒看到绿字「安装并上线成功！」即可关闭窗口。',
    '',
    `安装落盘位置：${normalizedBase}`,
    `默认文件收件箱：${normalizedBase}\\inbox`,
    '卸载方式：双击「一键卸载.bat」。',
    '',
  ].join('\r\n');

  const safeFolder = `LocalLink-${(label || 'agent').replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, '_')}`;

  const entries = [
    { name: `${safeFolder}/AnyDoorAgent.exe`, data: fs.readFileSync(agentExePath) },
    { name: `${safeFolder}/config.json`, data: Buffer.from(JSON.stringify(agentConfig, null, 2) + '\n', 'utf8') },
    { name: `${safeFolder}/install.ps1`, data: withBom(installPs1) },
    { name: `${safeFolder}/uninstall.ps1`, data: withBom(uninstallPs1) },
    { name: `${safeFolder}/一键安装.bat`, data: Buffer.from(installBat, 'ascii') },
    { name: `${safeFolder}/一键卸载.bat`, data: Buffer.from(uninstallBat, 'ascii') },
    { name: `${safeFolder}/使用说明.txt`, data: withBom(readmeTxt) },
  ];

  return {
    filename: `${safeFolder}.zip`,
    zipBuffer: buildZipBuffer(entries),
    certSha256,
    agentConfig,
  };
}

/**
 * 在线自举 PowerShell 脚本（供网页单文件 .cmd 和单行 PowerShell 命令调用）：
 * 自动提权（并等待子进程退出）-> 校验服务端证书指纹下载 AnyDoorAgent.exe -> 写入 config.json -> 锁 ACL -> 关休眠 -> 注册服务 -> 验证上线 -> 失败自动复制完整诊断日志
 */
export function buildOnlineInstallPs1({
  config,
  setupToken,
  deviceId,
  deviceToken,
  label,
  installBaseDir = DEFAULT_INSTALL_DIR,
}) {
  const { certSha256, normalizedBase, agentConfig } = buildAgentConfigObject({
    config,
    deviceId,
    deviceToken,
    installBaseDir,
  });

  const agentExeUrl = `${config.publicBaseUrl}/setup/${setupToken}/agent.exe`;
  const healthUrl = `${config.publicBaseUrl}/api/health`;
  const runtimeBaseUrl = `${config.publicBaseUrl}/setup/${setupToken}/runtime`;
  const diagUploadUrl = `${config.publicBaseUrl}/setup/${setupToken}/diag`;
  const packages = getRuntimePackages(config);
  const cfgB64 = Buffer.from(JSON.stringify(agentConfig, null, 2) + '\n', 'utf8').toString('base64');
  const safeLabel = String(label || 'Lab-PC').replace(/[`"$]/g, '');
  const tlsHelpers = buildPsTlsHelpersBlock();
  const dotnetPrecheck = buildPsDotNetPrecheckBlock({
    runtimeBaseUrlExpr: '$RuntimeBaseUrl',
    expectedFpExpr: '$ExpectedFp',
    dotnetFilename: packages.dotnet48.filename,
  });

  const script = `# LocalLink 网页在线一键安装脚本（设备: ${safeLabel}）
# 安装目录默认 ${normalizedBase}；任何机器上想换目录：
#   powershell -ExecutionPolicy Bypass -File 本脚本.ps1 -InstallDir "D:\\LocalLink"
param([switch]$NoPause, [string]$InstallDir)
$ErrorActionPreference = "Stop"

# 在 UAC 提权前就展开环境变量（避免提权到另一位管理员账号时 %LOCALAPPDATA% 跑偏）
if (-not $InstallDir) {
    $InstallDir = [Environment]::ExpandEnvironmentVariables("${normalizedBase}")
} else {
    $InstallDir = [Environment]::ExpandEnvironmentVariables($InstallDir)
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "正在请求管理员权限（UAC）..." -ForegroundColor Cyan
    $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "\`"$PSCommandPath\`"")
    if ($NoPause) { $argList += "-NoPause" }
    if ($InstallDir) { $argList += @("-InstallDir", "\`"$InstallDir\`"") }
    $p = Start-Process powershell -Verb RunAs -ArgumentList $argList -PassThru -Wait
    exit $p.ExitCode
}

$script:DiagLines = New-Object System.Collections.Generic.List[string]
function Write-Diag([string]$msg, [string]$color = "Gray") {
    $line = ("{0} {1}" -f (Get-Date -Format "HH:mm:ss"), $msg)
    $script:DiagLines.Add($line) | Out-Null
    Write-Host $msg -ForegroundColor $color
}

function Export-Diagnostic([string]$logsDir, [string]$reason) {
    $diagPath = Join-Path $env:TEMP "locallink-install-diag.txt"
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.AppendLine("===== LocalLink 网页直装诊断报告 =====")
    [void]$sb.AppendLine("时间: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')")
    [void]$sb.AppendLine("设备标签: ${safeLabel}  机器名: $env:COMPUTERNAME  用户: $env:USERNAME")
    [void]$sb.AppendLine("系统: $([Environment]::OSVersion.VersionString)  PS: $($PSVersionTable.PSVersion)")
    [void]$sb.AppendLine("安装目录: ${normalizedBase}")
    [void]$sb.AppendLine("服务端WSS: ${agentConfig.serverWssUrl}")
    [void]$sb.AppendLine("结论: $reason")
    [void]$sb.AppendLine("")
    [void]$sb.AppendLine("--- 执行步骤日志 ---")
    foreach ($l in $script:DiagLines) { [void]$sb.AppendLine($l) }
    [void]$sb.AppendLine("")
    [void]$sb.AppendLine("--- Windows 服务状态 ---")
    try { [void]$sb.AppendLine((sc.exe query AnyDoorAgent 2>&1 | Out-String).Trim()) } catch { [void]$sb.AppendLine($_.Exception.Message) }
    $todayLog = Join-Path $logsDir ("agent-" + (Get-Date -Format "yyyy-MM-dd") + ".log")
    if (Test-Path $todayLog) {
        [void]$sb.AppendLine("")
        [void]$sb.AppendLine("--- Agent 运行日志 ($todayLog 最后 30 行) ---")
        [void]$sb.AppendLine(((Get-Content -Path $todayLog -Tail 30 -Encoding UTF8 -ErrorAction SilentlyContinue) -join "\`r\`n"))
    }
    $fatalLog = Join-Path $logsDir "service-fatal.log"
    if (Test-Path $fatalLog) {
        [void]$sb.AppendLine("")
        [void]$sb.AppendLine("--- 服务启动异常日志 ---")
        [void]$sb.AppendLine(((Get-Content -Path $fatalLog -Tail 20 -Encoding UTF8 -ErrorAction SilentlyContinue) -join "\`r\`n"))
    }
    $report = $sb.ToString()
    [IO.File]::WriteAllText($diagPath, $report, (New-Object System.Text.UTF8Encoding($false)))
    if (Test-Path $logsDir) {
        try { [IO.File]::WriteAllText((Join-Path $logsDir "install-last-diag.txt"), $report, (New-Object System.Text.UTF8Encoding($false))) } catch {}
    }
    $uploadedId = $null
    if (Get-Command Invoke-AnyDoorUploadDiag -ErrorAction SilentlyContinue) {
        $uploadedId = Invoke-AnyDoorUploadDiag -DiagUrl "${diagUploadUrl}" -DiagFile $diagPath -ExpectedFp "${certSha256}" -Source "setup-win" -Stage "install" -Reason $reason
    }
    if ($uploadedId) {
        Write-Host ""
        Write-Host "=================================================" -ForegroundColor Green
        Write-Host "  已自动上传诊断报告到服务端（无需手动拷贝）！" -ForegroundColor Green
        Write-Host "  诊断编号: $uploadedId" -ForegroundColor Green
        Write-Host "  排查命令: ad.mjs diags $uploadedId" -ForegroundColor Green
        Write-Host "=================================================" -ForegroundColor Green
    }
    try {
        $report | clip.exe
        Write-Host ""
        Write-Host "=================================================" -ForegroundColor Yellow
        Write-Host "  已将完整诊断日志复制到剪贴板！" -ForegroundColor Yellow
        Write-Host "  日志文件: $diagPath" -ForegroundColor Yellow
        if (-not $uploadedId) {
            Write-Host "  （未能自动上传到服务端，请按 Ctrl+V 粘贴发给 Agent 排查）" -ForegroundColor Yellow
        }
        Write-Host "=================================================" -ForegroundColor Yellow
    } catch {
        Write-Host "诊断报告已保存至: $diagPath" -ForegroundColor Yellow
    }
}

function Pause-Exit([int]$code) {
    if (-not $NoPause) {
        Write-Host ""
        Read-Host "按回车键关闭窗口" | Out-Null
    }
    exit $code
}

$BaseDir = [Environment]::ExpandEnvironmentVariables($(if ($InstallDir) { $InstallDir } else { "${normalizedBase}" })).Trim().TrimEnd('\')
if ($BaseDir -notmatch '^[A-Za-z]:\\\\') {
    Write-Host "安装目录不合法: $BaseDir（需要形如 C:\\LocalLink 或 %LOCALAPPDATA%\\AnyDoor）" -ForegroundColor Red
    Pause-Exit 1
}
$logsDir = Join-Path $BaseDir "logs"

${tlsHelpers}

try {
    $ServiceName = "AnyDoorAgent"
    $ExpectedFp = "${certSha256}"
    $AgentUrl = "${agentExeUrl}"
    $HealthUrl = "${healthUrl}"
    $RuntimeBaseUrl = "${runtimeBaseUrl}"
    $ConfigB64 = "${cfgB64}"

    $agentDir   = Join-Path $BaseDir "agent"        # 只放程序 + 配置（极简，用户不需要碰）
    # 数据目录（用户唯一需要关心的那个）：文档\AnyDoor\{inbox,logs,cache,scripts}
    # 这样 %LOCALAPPDATA%\AnyDoor 里只剩 agent\AnyDoorAgent.exe 与 agent\config.json。
    $DocsRoot   = [Environment]::GetFolderPath('MyDocuments')
    if (-not $DocsRoot) { $DocsRoot = Join-Path $env:USERPROFILE 'Documents' }
    $DataRoot   = Join-Path $DocsRoot 'AnyDoor'
    $inboxDir   = Join-Path $DataRoot 'inbox'
    $logsDir    = Join-Path $DataRoot 'logs'
    $cacheDir   = Join-Path $DataRoot 'cache'
    $scriptsDir = Join-Path $DataRoot 'scripts'

    Write-Host "=========================================" -ForegroundColor Cyan
    Write-Host "  LocalLink 网页直装（设备: ${safeLabel}）" -ForegroundColor Cyan
    Write-Host "  安装目录: $BaseDir" -ForegroundColor Cyan
    Write-Host "=========================================" -ForegroundColor Cyan

${dotnetPrecheck}

    Write-Diag "[1/6] 准备目录（程序 $BaseDir，数据 $DataRoot）..." "White"
    New-Item -ItemType Directory -Force -Path $agentDir, $inboxDir, $scriptsDir, $logsDir, $cacheDir | Out-Null

    # 旧版把 inbox/logs 放在安装目录里：搬一次到数据目录，避免用户重装后找不到旧文件
    # （只在目标目录为空时搬，绝不自作主张覆盖新数据）
    foreach ($pair in @(@('inbox', $inboxDir), @('logs', $logsDir), @('scripts', $scriptsDir))) {
        $legacy = Join-Path $BaseDir $pair[0]
        $target = $pair[1]
        if ((Test-Path $legacy) -and -not (Get-ChildItem -Path $target -Force -ErrorAction SilentlyContinue)) {
            try {
                Get-ChildItem -Path $legacy -Force -ErrorAction SilentlyContinue | ForEach-Object {
                    Move-Item -Path $_.FullName -Destination $target -Force -ErrorAction SilentlyContinue
                }
                if (-not (Get-ChildItem -Path $legacy -Force -ErrorAction SilentlyContinue)) {
                    Remove-Item -Path $legacy -Recurse -Force -ErrorAction SilentlyContinue
                }
                Write-Diag "  已把旧 $($pair[0]) 搬到 $target" "DarkGray"
            } catch {}
        }
    }

    # 旧版还会在安装目录里留下 presence.txt：数据都在数据目录了，这里只手一下免得用户看到杂文件
    Remove-Item -Path (Join-Path $BaseDir 'presence.txt') -Force -ErrorAction SilentlyContinue
    foreach ($stale in @('inbox', 'logs', 'scripts', 'cache')) {
        $p2 = Join-Path $BaseDir $stale
        if (Test-Path $p2) {
            if (-not (Get-ChildItem -Path $p2 -Force -ErrorAction SilentlyContinue)) {
                Remove-Item -Path $p2 -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    Write-Diag "[2/6] 停止旧服务（如有）..." "White"
    sc.exe stop $ServiceName 2>&1 | Out-Null
    Start-Sleep -Seconds 1

    Write-Diag "[3/6] 检测中心服务器连通性并拉取 AnyDoorAgent.exe..." "White"
    $healthRaw = Invoke-AnyDoorPinnedText -Url $HealthUrl -ExpectedFp $ExpectedFp -TimeoutSec 30
    Write-Diag "  中心服务器连通正常: $healthRaw" "DarkGray"

    $dstExe = Join-Path $agentDir "AnyDoorAgent.exe"
    $dstCfg = Join-Path $agentDir "config.json"
    $dlStatus = 0
    try {
        $dlStatus = Invoke-AnyDoorPinnedDownload -Url $AgentUrl -OutFile $dstExe -ExpectedFp $ExpectedFp -TimeoutSec 120
    } catch {
        Write-Diag "  下载 agent.exe 失败: $($_.Exception.Message)" "Red"
        Export-Diagnostic $logsDir ("agent.exe 下载失败: " + $_.Exception.Message)
        Pause-Exit 1
    }
    if ($dlStatus -ne 200) {
        if ($dlStatus -eq 404) {
            Write-Diag "  服务器上找不到 agent 安装包（agent.exe 404）" "Red"
            Write-Diag "  这不是本机网络问题：服务器的 agent/bin/AnyDoorAgent.exe 缺失，需在服务器上放好后再试" "Yellow"
        } else {
            Write-Diag "  下载 agent.exe 失败（HTTP $dlStatus）" "Red"
        }
        Export-Diagnostic $logsDir "agent.exe 下载失败（HTTP $dlStatus）"
        Pause-Exit 1
    }
    $exeLen = (Get-Item $dstExe).Length
    Write-Diag "  已下载 AnyDoorAgent.exe ($exeLen bytes)" "DarkGray"

    $cfgJson = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($ConfigB64))
    $cfgObj = $cfgJson | ConvertFrom-Json
    $cfgObj.inboxDir = $inboxDir
    $cfgObj.logsDir = $logsDir
    # ConvertFrom-Json 出来的对象只有模板里已有的属性；新增字段必须 Add-Member -Force，
    # 直接赋值会抛「在此对象上找不到属性 cacheDir」（2026-12-09 现场踩到，装到一半就断）。
    $cfgObj | Add-Member -NotePropertyName cacheDir -NotePropertyValue $cacheDir -Force
    $cfgObj | Add-Member -NotePropertyName dataDir -NotePropertyValue $DataRoot -Force
    # 不限目录：个人自用场景逐个加白名单只是折腾（PathGuard 仍拦 UNC/控制字符/保留设备名）
    $cfgObj.allowedRoots = @('*')
    [IO.File]::WriteAllText($dstCfg, ($cfgObj | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))

    Write-Diag "[4/6] 收紧 config.json 权限（仅 SYSTEM 与 Administrators 可读）..." "White"
    $aclOut = (icacls $dstCfg /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) { throw "icacls 失败: $aclOut" }

    Write-Diag "[5/6] 关闭接通电源自动休眠（保留 15 分钟息屏）..." "White"
    powercfg /change standby-timeout-ac 0 2>&1 | Out-Null
    powercfg /change monitor-timeout-ac 15 2>&1 | Out-Null

    Write-Diag "[6/6] 注册开机自启与崩溃恢复服务..." "White"
    # ---- 升级兼容：清理旧服务名 LocalLinkAgent（2026-12-08 改名 AnyDoorAgent）----
    # 不清理会让新旧两个服务同时跑，抢同一个 config.json 与同一份 deviceId。
    if ($ServiceName -ne "LocalLinkAgent") {
      $legacyQ = (sc.exe query "LocalLinkAgent" 2>&1 | Out-String)
      if ($legacyQ -match "SERVICE_NAME") {
        Write-Diag "  检测到旧服务 LocalLinkAgent，停止并删除..." "Yellow"
        sc.exe stop "LocalLinkAgent" 2>&1 | Out-Null
        for ($i=0; $i -lt 15; $i++) {
          if (((sc.exe query "LocalLinkAgent" 2>&1 | Out-String) -notmatch "RUNNING")) { break }
          Start-Sleep -Milliseconds 1000
        }
        sc.exe delete "LocalLinkAgent" 2>&1 | Out-Null
        Start-Sleep -Milliseconds 800
      }
      try { Remove-NetFirewallRule -DisplayName "*LocalLink*" -ErrorAction SilentlyContinue } catch {}
    }

    sc.exe delete $ServiceName 2>&1 | Out-Null
    Start-Sleep -Milliseconds 600
    $binPath = "\`"$dstExe\`" --config \`"$dstCfg\`""
    $scCreate = (sc.exe create $ServiceName binPath= $binPath start= auto DisplayName= "AnyDoor Device Agent" 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) { throw "sc create 失败 ($LASTEXITCODE): $scCreate" }
    sc.exe description $ServiceName "LocalLink 内网出站自连通道被控端服务" 2>&1 | Out-Null
    sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/10000/restart/30000 2>&1 | Out-Null
    $scStart = (sc.exe start $ServiceName 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) { throw "sc start 失败 ($LASTEXITCODE): $scStart" }

    Write-Diag "正在验证实时上线握手（最多等待 15 秒）..." "Yellow"
    $todayLog = Join-Path $logsDir ("agent-" + (Get-Date -Format "yyyy-MM-dd") + ".log")
    $online = $false
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-Path $todayLog) {
            $tail = Get-Content -Path $todayLog -Tail 25 -Encoding UTF8 -ErrorAction SilentlyContinue
            if ($tail -match "握手成功") {
                $online = $true
                break
            }
        }
    }

    if ($online) {
        Write-Diag "握手成功！设备已在线。" "Green"
        Write-Host ""
        Write-Host "=========================================" -ForegroundColor Green
        Write-Host "  安装并上线成功！本机已连接中心服务" -ForegroundColor Green
        Write-Host "  默认文件收件箱: $inboxDir" -ForegroundColor Green
        Write-Host "=========================================" -ForegroundColor Green
        Pause-Exit 0
    } else {
        Write-Diag "15 秒内未检测到握手成功日志，打印最后几行日志：" "Yellow"
        if (Test-Path $todayLog) {
            Get-Content -Path $todayLog -Tail 15 -Encoding UTF8 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "  $_" -ForegroundColor DarkYellow }
        }
        Export-Diagnostic $logsDir "服务已启动，但 15 秒内未完成在线握手"
        Pause-Exit 1
    }
}
catch {
    Write-Diag "[安装失败] $($_.Exception.Message)" "Red"
    Export-Diagnostic $logsDir ("安装异常: " + $_.Exception.Message)
    Pause-Exit 1
}
`;

  return { scriptBuffer: withBom(script), certSha256 };
}

/**
 * 极简免解压单文件 .cmd 安装器（纯 ASCII）：
 * - 修复原版 UAC 提权导致 $tmp 被提前删除的竞态 bug；
 * - 任何下载或启动异常均保存并自动复制诊断日志到剪贴板，且窗口必定暂停展示错误；
 * - 用「单引号可读脚本 + -Command」下发引导：脚本内不得出现任何双引号，
 *   因为外层 "..." 一旦被内嵌双引号截断，PowerShell 就会报 MissingEndCurlyBrace（2026-12-03 实测）。
 * - 禁止使用 -EncodedCommand：base64 脚本块会被火绒直接当作木马查杀（实测运行即被删）。
 */
function buildBootstrapStatements({ certSha256, ps1Url, publicBaseUrl, pickDir = false, defaultDir = '' }) {
  // 全部使用单引号，保证同一份脚本既能 base64 下发、也能作为可读单行命令粘贴执行
  // 注：cmd 安装器要求纯 ASCII（assertAscii），这里的提示文案必须用英文
  const safeDefault = String(defaultDir || '').replace(/['"`$;&|<>*?\r\n\t]/g, '');
  const pickStatements = pickDir
    ? [
        `Add-Type -AssemblyName System.Windows.Forms`,
        `$fb=New-Object System.Windows.Forms.FolderBrowserDialog`,
        `$fb.Description='Choose the AnyDoor install folder'`,
        `$initDir=[Environment]::ExpandEnvironmentVariables('${safeDefault || '%LOCALAPPDATA%\\AnyDoor'}')`,
        `if(-not (Test-Path $initDir)){$initDir=$env:LOCALAPPDATA}`,
        `$fb.SelectedPath=$initDir`,
        `$fb.ShowNewFolderButton=$true`,
        `if($fb.ShowDialog() -ne 'OK'){ Write-Host '[CANCELLED] Installation cancelled at folder picker.' -ForegroundColor Yellow; exit 0 }`,
        `$dir=$fb.SelectedPath`,
        `if(-not $dir){ Write-Host '[CANCELLED] No folder selected.' -ForegroundColor Yellow; exit 0 }`,
      ]
    : [];
  const runInstaller = pickDir
    ? `& powershell -NoProfile -ExecutionPolicy Bypass -File $tmp -InstallDir $dir`
    : `& powershell -NoProfile -ExecutionPolicy Bypass -File $tmp`;
  return [
    `$ErrorActionPreference='Stop'`,
    `$fp='${certSha256}'`,
    `$url='${ps1Url}'`,
    `$nl=[Environment]::NewLine`,
    `$tmp=Join-Path $env:TEMP ('locallink-setup-'+(Get-Random)+'.ps1')`,
    `try {`,
    `Write-Host '[1/2] Connecting to ${publicBaseUrl} ...' -ForegroundColor Cyan`,
    ...buildPsBootPinStatements(),
    ...pickStatements,
    `(New-Object Net.WebClient).DownloadFile($url,$tmp)`,
    `Write-Host '[2/2] Running installer (UAC may prompt)...' -ForegroundColor Cyan`,
    runInstaller,
    `$ec=$LASTEXITCODE`,
    `Remove-Item -Force -ErrorAction SilentlyContinue $tmp`,
    `exit $ec`,
    `} catch {`,
    `$sc=''`,
    `try { $ex=$_.Exception; if(-not $ex.Response -and $ex.InnerException){ $ex=$ex.InnerException }; if($ex.Response){ $sc=[int]$ex.Response.StatusCode } } catch {}`,
    `if($sc -eq 410 -or $sc -eq 404){ Write-Host '[HINT] Install link expired or already used (valid 15 min). Go back to the browser and click New package / Install again to get a fresh link.' -ForegroundColor Yellow }`,
    `if($sc -eq 0 -and $_.Exception.Message -match 'SSL|TLS|certificate|Cert'){ Write-Host '[HINT] TLS handshake failed: check that the server certificate was not replaced and that port 8100 is not intercepted.' -ForegroundColor Yellow }`,
    `$msg='LocalLink Bootstrap Failed'+$nl+('Time: '+(Get-Date))+$nl+('URL: '+$url)+$nl+('Error: '+$_.Exception.ToString())`,
    `$diag=Join-Path $env:TEMP 'locallink-install-diag.txt'`,
    `[IO.File]::WriteAllText($diag,$msg,[Text.Encoding]::UTF8)`,
    `try { $msg | clip.exe } catch {}`,
    `Write-Host ''`,
    `Write-Host '[ERROR] Bootstrap failed:' -ForegroundColor Red`,
    `Write-Host $_.Exception.Message -ForegroundColor Red`,
    `Write-Host ('Full log copied to clipboard & saved to: '+$diag) -ForegroundColor Yellow`,
    `exit 1`,
    `}`,
  ];
}

export function buildSingleFileCmd({ config, setupToken, label, pickDir = false, installBaseDir = '' }) {
  const certSha256 = computeServerCertSha256(config.tls.certPath);
  const ps1Url = `${config.publicBaseUrl}/setup/${setupToken}.ps1`;
  const safeName = (label || 'agent').replace(/[^a-zA-Z0-9._-]/g, '_');

  const statements = buildBootstrapStatements({
    certSha256,
    ps1Url,
    publicBaseUrl: config.publicBaseUrl,
    pickDir: Boolean(pickDir),
    defaultDir: installBaseDir || DEFAULT_INSTALL_DIR,
  });
  const psBootstrap = statements.map((s) => s.trim()).join('; ');
  if (psBootstrap.includes('"')) {
    throw new Error('引导脚本不得包含双引号：会被外层 -Command "..." 截断导致 PowerShell 解析失败');
  }

  const cmd = [
    '@echo off',
    `title LocalLink Installer (${safeName})`,
    'echo ==========================================',
    `echo   LocalLink Web Installer (${safeName})`,
    'echo ==========================================',
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "${psBootstrap}"`,
    'if %errorlevel% neq 0 (',
    '  echo.',
    '  echo [!] Installation failed or cancelled. Diagnostic log was copied to clipboard.',
    '  pause',
    ')',
    '',
  ].join('\r\n');

  // 可读版单行命令：仅用单引号，可直接粘贴进 PowerShell 执行（不经过 cmd 引号解析）
  const psOneLiner = psBootstrap;

  return {
    filename: `Install-LocalLink-${safeName}.cmd`,
    cmdBuffer: Buffer.from(assertAscii(cmd, 'cmd 安装器'), 'ascii'),
    psOneLiner,
  };
}

/**
 * 免登录被控端自助安装落地页（/install/:setupToken，15 分钟有效，上线即作废）
 */
export function renderInstallPageHtml({ label, setupToken, psOneLiner, installBaseDir, expiresAt }) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const remainMin = Math.max(1, Math.ceil((expiresAt - Date.now()) / 60000));
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>安装 LocalLink - ${esc(label)}</title>
  <style>
    body { margin: 0; font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; background: #f4f6f9; color: #1b2430; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 20px; }
    .card { max-width: 560px; width: 100%; background: #fff; border: 1px solid #dfe4ec; border-radius: 14px; padding: 28px; box-shadow: 0 12px 32px rgba(15,23,42,.08); }
    h1 { margin: 0 0 6px; font-size: 22px; }
    .muted { color: #64748b; font-size: 13px; }
    .big-btn { display: block; width: 100%; text-align: center; text-decoration: none; background: #2563eb; color: #fff; font-weight: 600; font-size: 16px; padding: 14px 18px; border-radius: 10px; margin: 20px 0 10px; box-sizing: border-box; }
    .big-btn:hover { background: #1d4ed8; }
    .steps { background: #f8fafc; border-radius: 8px; padding: 12px 14px; font-size: 13px; line-height: 1.7; margin-bottom: 16px; }
    details { border-top: 1px solid #eef2f6; padding-top: 12px; margin-top: 12px; }
    summary { cursor: pointer; font-size: 13px; color: #2563eb; font-weight: 500; }
    pre { background: #0f172a; color: #e2e8f0; padding: 10px; border-radius: 8px; overflow-x: auto; font-size: 12px; white-space: pre-wrap; word-break: break-all; }
    .copy-btn { border: 1px solid #cbd5e1; background: #fff; padding: 5px 12px; border-radius: 6px; cursor: pointer; font-size: 12px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>安装 LocalLink 被控端</h1>
    <div class="muted">目标设备：<strong>${esc(label)}</strong> · 安装路径：<code>${esc(installBaseDir)}</code> · 本链接约 ${remainMin} 分钟后或上线后自动失效</div>

    <a class="big-btn" href="/setup/${esc(setupToken)}/install.cmd">一键下载安装程序（免解压，直接点击运行）</a>

    <div class="steps">
      <strong>两步完成：</strong><br />
      1. 点击上方蓝色按钮下载单文件安装程序（仅 ~1KB，无需解压）；<br />
      2. 在浏览器右上角下载栏<strong>直接点击它运行</strong>，约 5 秒看到绿字「安装并上线成功！」即完成。
    </div>

    <details>
      <summary>方式二：在 PowerShell 中粘贴一行命令安装</summary>
      <pre id="ps-cmd">${esc(psOneLiner)}</pre>
      <button class="copy-btn" onclick="navigator.clipboard.writeText(document.getElementById('ps-cmd').textContent).then(()=>this.textContent='已复制！')">复制命令</button>
    </details>

    <details>
      <summary>方式三：下载完整离线 ZIP 包（适合无直连或留存备份）</summary>
      <p class="muted"><a href="/setup/${esc(setupToken)}/package.zip">点击下载离线完整包 (.zip)</a>，解压后双击「一键安装.bat」。</p>
    </details>
  </div>
</body>
</html>`;
}
