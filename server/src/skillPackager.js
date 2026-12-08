import fs from 'node:fs';
import path from 'node:path';
import { SERVER_ROOT } from './config.js';
import { buildZipBuffer, computeServerCertSha256 } from './agentPackager.js';

export const SKILL_NAME = 'locallink';
export const SKILL_ROOT = path.resolve(SERVER_ROOT, '..', 'skills', SKILL_NAME);

// /skill-setup/:token/raw/:file 白名单（防路径穿越）
export const SKILL_FILES = ['SKILL.md', 'scripts/ll.mjs', 'references/api.md'];

const withBom = (str) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(str, 'utf8')]);

const readSkillFile = (rel) => {
  const full = path.join(SKILL_ROOT, rel);
  if (!SKILL_FILES.includes(rel)) throw new Error(`不在 Skill 分发白名单内: ${rel}`);
  if (!fs.existsSync(full)) throw new Error(`Skill 源文件缺失: ${full}`);
  return fs.readFileSync(full);
};

export function assertSkillSourceReady() {
  const missing = SKILL_FILES.filter((f) => !fs.existsSync(path.join(SKILL_ROOT, f)));
  if (missing.length) throw new Error(`Skill 源文件缺失: ${missing.join(', ')}（期望目录 ${SKILL_ROOT}）`);
}

export function readSkillRaw(rel) {
  return readSkillFile(rel);
}

export function buildSkillClientConfig({ config, token, defaultDevice = '' }) {
  return {
    baseUrl: config.publicBaseUrl,
    certSha256: computeServerCertSha256(config.tls.certPath),
    token,
    defaultDevice,
  };
}

/**
 * Windows 安装脚本（UTF-8 BOM，由 -File 执行）。
 * 安装到 ~/.agents/skills/locallink，并同步 ~/.codex/skills 与 ~/.claude/skills（Junction，失败则复制），
 * 凭证写入 ~/.locallink/config.json（ACL 收紧到当前用户）。
 */
export function buildSkillInstallPs1({ config, token, defaultDevice = '', setupToken }) {
  const certSha256 = computeServerCertSha256(config.tls.certPath);
  const baseUrl = config.publicBaseUrl;
  const cfgJson = JSON.stringify(buildSkillClientConfig({ config, token, defaultDevice }), null, 2);
  const cfgB64 = Buffer.from(cfgJson + '\n', 'utf8').toString('base64');

  const files = SKILL_FILES.map((rel) => ({
    rel,
    url: `${baseUrl}/skill-setup/${setupToken}/raw/${rel}`,
  }));
  const fileLines = files
    .map((f) => `    @{ Rel='${f.rel}'; Url='${f.url}' }`)
    .join('\n');

  const script = `# LocalLink Skill 安装脚本（Windows）
# 只做三件事：拉取 Skill 文件 -> 写本机凭证 -> 同步到 .codex / .claude
$ErrorActionPreference = "Stop"

$CertSha256 = "${certSha256}"
$BaseUrl    = "${baseUrl}"
$SkillRoot  = Join-Path $env:USERPROFILE ".agents\\skills\\${SKILL_NAME}"
$CredDir    = Join-Path $env:USERPROFILE ".locallink"
$CredFile   = Join-Path $CredDir "config.json"
$CfgB64     = "${cfgB64}"

$script:Errors = New-Object System.Collections.Generic.List[string]
function Info($m) { Write-Host $m -ForegroundColor Cyan }
function Ok($m)   { Write-Host ("  [OK] " + $m) -ForegroundColor Green }
function Warn($m) { Write-Host ("  [!] " + $m) -ForegroundColor Yellow; $script:Errors.Add($m) }

Info "LocalLink Skill 安装"
Info ("  Skill 目录: " + $SkillRoot)
Info ("  凭证文件  : " + $CredFile)

# 1) 证书指纹固定校验（不依赖系统信任库，也不使用 base64 编码命令，防杀软误报）
[Net.ServicePointManager]::SecurityProtocol = 3072
[Net.ServicePointManager]::ServerCertificateValidationCallback = {
    param($s, $cert, $chain, $errs)
    if ($errs -eq [Net.Security.SslPolicyErrors]::None) { return $true }
    if ($null -eq $cert) { return $false }
    $sha = [Security.Cryptography.SHA256]::Create()
    $actual = ($sha.ComputeHash($cert.GetRawCertData()) | ForEach-Object { $_.ToString("x2") }) -join ""
    return $actual -eq $CertSha256
}

$wc = New-Object Net.WebClient
$wc.Headers.Add('Cache-Control', 'no-store')

# 2) 拉取 Skill 文件
$targets = @(
${fileLines}
)

foreach ($t in $targets) {
    $dst = Join-Path $SkillRoot $t.Rel
    $dir = Split-Path -Parent $dst
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $wc.DownloadFile($t.Url, $dst)
    Ok ($t.Rel + " (" + (Get-Item $dst).Length + " bytes)")
}

# 3) 写入本机凭证（只给当前用户读）
if (-not (Test-Path $CredDir)) { New-Item -ItemType Directory -Force -Path $CredDir | Out-Null }
[IO.File]::WriteAllBytes($CredFile, [Convert]::FromBase64String($CfgB64))
try {
    $grantSelf = "$env:USERNAME" + ':(F)'
    icacls $CredFile /inheritance:r /grant:r $grantSelf "SYSTEM:(F)" | Out-Null
} catch {
    Warn "凭证文件 ACL 收紧失败（不影响使用）"
}
Ok "凭证已写入（仅当前用户可读）"

# 4) 同步到 Codex / Claude Code 的技能目录（优先 Junction，失败则复制；同源 Junction 自动跳过避免自删）
function Resolve-RealDir([string]$p) {
    try {
        $it = Get-Item -LiteralPath $p -ErrorAction Stop
        if ($it.LinkType -and $it.Target) {
            $t = @($it.Target)[0]
            if ($t) { return [IO.Path]::GetFullPath($t).TrimEnd('\\') }
        }
        return [IO.Path]::GetFullPath($it.FullName).TrimEnd('\\')
    } catch {
        return [IO.Path]::GetFullPath($p).TrimEnd('\\')
    }
}
$realAgentsSkills = Resolve-RealDir (Split-Path -Parent $SkillRoot)
foreach ($vendor in @('.codex', '.claude')) {
    $vendorSkills = Join-Path $env:USERPROFILE ($vendor + "\\skills")
    if (-not (Test-Path $vendorSkills)) { continue }
    if ((Resolve-RealDir $vendorSkills) -ieq $realAgentsSkills) {
        Ok ($vendor + " 与 .agents 共用同一技能目录，无需重复同步")
        continue
    }
    $linkPath = Join-Path $vendorSkills "${SKILL_NAME}"
    if (Test-Path $linkPath) { Remove-Item -Recurse -Force $linkPath -ErrorAction SilentlyContinue }
    $made = $false
    try {
        New-Item -ItemType Junction -Path $linkPath -Target $SkillRoot -ErrorAction Stop | Out-Null
        $made = $true
        Ok ($vendor + " 已建立 Junction")
    } catch {
        try {
            Copy-Item -Recurse -Force $SkillRoot $linkPath
            $made = $true
            Ok ($vendor + " 已复制副本")
        } catch {
            Warn ($vendor + " 同步失败: " + $_.Exception.Message)
        }
    }
    if (-not $made) { Warn ($vendor + " 未同步") }
}

# 5) 检查 Node 运行时（ll.mjs 需要 Node >= 18）
$nodeOk = $false
try {
    $v = (& node -v) 2>$null
    if ($v -match 'v(\\d+)') {
        if ([int]$Matches[1] -ge 18) { $nodeOk = $true; Ok ("Node " + $v) }
        else { Warn ("Node 版本过低: " + $v + "（需要 >= 18）") }
    }
} catch {
    Warn "未检测到 node（请安装 Node.js >= 18 后重试 doctor）"
}

Write-Host ""
if ($script:Errors.Count -eq 0) {
    Write-Host "LocalLink Skill 安装完成 ✅" -ForegroundColor Green
} else {
    Write-Host ("安装完成，但有 " + $script:Errors.Count + " 个警告（见上方 [!]）") -ForegroundColor Yellow
}
Write-Host ""
Write-Host "下一步自检：" -ForegroundColor Cyan
Write-Host ('  node "' + (Join-Path $SkillRoot 'scripts\\ll.mjs') + '" doctor') -ForegroundColor Gray
Write-Host ""
`;
  return withBom(script);
}

/**
 * macOS / Linux 安装脚本（bash）。同样先做证书指纹固定校验，再落盘。
 */
export function buildSkillInstallSh({ config, token, defaultDevice = '', setupToken }) {
  const certSha256 = computeServerCertSha256(config.tls.certPath);
  const baseUrl = config.publicBaseUrl;
  const hostPort = baseUrl.replace(/^https?:\/\//, '');
  const cfgJson = JSON.stringify(buildSkillClientConfig({ config, token, defaultDevice }), null, 2);
  const cfgB64 = Buffer.from(cfgJson + '\n', 'utf8').toString('base64');

  return `#!/usr/bin/env bash
# LocalLink Skill 安装脚本（macOS / Linux）
set -euo pipefail

CERT_SHA256="${certSha256}"
BASE_URL="${baseUrl}"
HOST_PORT="${hostPort}"
SKILL_ROOT="$HOME/.agents/skills/${SKILL_NAME}"
CRED_DIR="$HOME/.locallink"
CRED_FILE="$CRED_DIR/config.json"
CFG_B64="${cfgB64}"

info() { printf '\\033[36m%s\\033[0m\\n' "$1"; }
ok()   { printf '  \\033[32m[OK]\\033[0m %s\\n' "$1"; }
warn() { printf '  \\033[33m[!]\\033[0m %s\\n' "$1"; }

info "LocalLink Skill 安装"
info "  Skill 目录: $SKILL_ROOT"
info "  凭证文件  : $CRED_FILE"

command -v curl >/dev/null || { echo "缺少 curl"; exit 1; }

# 1) 证书指纹固定校验（deny by default：不一致直接退出）
if command -v openssl >/dev/null; then
  ACTUAL=$(echo | openssl s_client -connect "$HOST_PORT" -servername "$HOST_PORT" 2>/dev/null \\
    | openssl x509 -noout -fingerprint -sha256 2>/dev/null \\
    | sed 's/^.*=//' | tr -d ':' | tr 'A-F' 'a-f')
  if [ -z "$ACTUAL" ]; then
    echo "无法获取服务端证书指纹（$HOST_PORT），已中止"; exit 1
  fi
  if [ "$ACTUAL" != "$CERT_SHA256" ]; then
    echo "服务端证书指纹不匹配！"; echo "  期望: $CERT_SHA256"; echo "  实际: $ACTUAL"; exit 1
  fi
  ok "证书指纹校验通过"
else
  warn "未安装 openssl，跳过指纹校验（建议安装后重试）"
fi

# 2) 拉取 Skill 文件
mkdir -p "$SKILL_ROOT/scripts" "$SKILL_ROOT/references" "$CRED_DIR"
for rel in SKILL.md scripts/ll.mjs references/api.md; do
  curl -fsSk "$BASE_URL/skill-setup/${setupToken}/raw/$rel" -o "$SKILL_ROOT/$rel"
  ok "$rel"
done

# 3) 写入凭证（600）
printf '%s' "$CFG_B64" | base64 -d > "$CRED_FILE"
chmod 600 "$CRED_FILE"
ok "凭证已写入（600）"

# 4) 同步到 .codex / .claude（同源软链自动跳过，避免自删）
REAL_AGENTS_DIR="$(cd "$(dirname "$SKILL_ROOT")" && pwd -P)"
for vendor in .codex .claude; do
  vdir="$HOME/$vendor/skills"
  [ -d "$vdir" ] || continue
  if [ "$(cd "$vdir" && pwd -P)" = "$REAL_AGENTS_DIR" ]; then
    ok "$vendor 与 .agents 共用同一技能目录，无需重复同步"
    continue
  fi
  rm -rf "$vdir/${SKILL_NAME}"
  ln -sfn "$SKILL_ROOT" "$vdir/${SKILL_NAME}" && ok "$vendor 已建立 symlink" || warn "$vendor 同步失败"
done

# 5) Node 检查
if command -v node >/dev/null; then
  NODE_MAJOR=$(node -v | sed 's/^v//' | cut -d. -f1)
  if [ "$NODE_MAJOR" -ge 18 ]; then ok "node $(node -v)"; else warn "Node 版本过低（需要 >= 18）"; fi
else
  warn "未检测到 node（请安装 Node.js >= 18）"
fi

echo ""
echo "LocalLink Skill 安装完成 ✅"
echo ""
echo "下一步自检："
echo "  node \\"$SKILL_ROOT/scripts/ll.mjs\\" doctor"
`;
}

/**
 * 一键安装命令行（纯 ASCII、只用单引号、禁用 -EncodedCommand）
 */
export function buildSkillOneLiners({ config, setupToken }) {
  const certSha256 = computeServerCertSha256(config.tls.certPath);
  const ps1Url = `${config.publicBaseUrl}/skill-setup/${setupToken}/install.ps1`;
  const shUrl = `${config.publicBaseUrl}/skill-setup/${setupToken}/install.sh`;

  const psBodyStatements = [
    `$ErrorActionPreference='Stop'`,
    `$fp='${certSha256}'`,
    `$url='${ps1Url}'`,
    `$tmp=Join-Path $env:TEMP ('locallink-skill-'+(Get-Random)+'.ps1')`,
    `[Net.ServicePointManager]::SecurityProtocol=3072`,
    `[Net.ServicePointManager]::ServerCertificateValidationCallback={param($s,$c,$ch,$e) if($e -eq 0){return $true}; if($null -eq $c){return $false}; $sha=[Security.Cryptography.SHA256]::Create(); $h=($sha.ComputeHash($c.GetRawCertData())|ForEach-Object{$_.ToString('x2')})-join''; return $h -eq $fp}`,
    `try { (New-Object Net.WebClient).DownloadFile($url,$tmp); & powershell -NoProfile -ExecutionPolicy Bypass -File $tmp } finally { Remove-Item -Force -ErrorAction SilentlyContinue $tmp }`,
  ];
  // 可直接粘贴到 PowerShell 执行（不包双引号，避免 $var 被 PowerShell 提前展开；不调用 exit，避免关闭用户终端）
  const psOneLiner = `& { ${psBodyStatements.map((s) => s.trim()).join('; ')} }`;
  const psCmdBody = [...psBodyStatements, `exit $LASTEXITCODE`].map((s) => s.trim()).join('; ');
  // .cmd/一行命令必须纯 ASCII：中文提示一律放在被下载的 .ps1 里
  const nonAscii = [...psOneLiner].find((ch) => ch.charCodeAt(0) > 0x7f);
  if (nonAscii) throw new Error('Skill 安装一行命令包含非 ASCII 字符: ' + nonAscii);

  const shOneLiner = `sh -c "$(curl -fsSk ${shUrl})"`;

  return {
    psOneLiner,
    shOneLiner,
    psCommandLine: `powershell -NoProfile -ExecutionPolicy Bypass -Command "${psCmdBody}"`,
    shCommandLine: shOneLiner,
  };
}

export function buildSkillZip({ config, token, setupToken, defaultDevice = '' }) {
  assertSkillSourceReady();
  const cfg = buildSkillClientConfig({ config, token, defaultDevice });

  const entries = [
    { name: `${SKILL_NAME}/SKILL.md`, data: readSkillFile('SKILL.md') },
    { name: `${SKILL_NAME}/scripts/ll.mjs`, data: readSkillFile('scripts/ll.mjs') },
    { name: `${SKILL_NAME}/references/api.md`, data: readSkillFile('references/api.md') },
    { name: `${SKILL_NAME}/config.json`, data: Buffer.from(JSON.stringify(cfg, null, 2) + '\n', 'utf8') },
    { name: 'install.ps1', data: buildSkillInstallPs1({ config, token, defaultDevice, setupToken }) },
    { name: 'install.sh', data: Buffer.from(buildSkillInstallSh({ config, token, defaultDevice, setupToken }), 'ascii') },
    {
      name: 'README.txt',
      data: withBom(
        [
          'LocalLink Skill 离线安装包',
          '=========================',
          '',
          'Windows: 右键 install.ps1 → 使用 PowerShell 运行（或 powershell -ExecutionPolicy Bypass -File install.ps1）',
          'macOS/Linux: chmod +x install.sh && ./install.sh',
          '',
          `Skill 目标目录: ~/.agents/skills/${SKILL_NAME}（同时同步 ~/.codex/skills 与 ~/.claude/skills）`,
          '凭证文件: ~/.locallink/config.json',
          '',
        ].join('\r\n')
      ),
    },
  ];

  return {
    filename: `LocalLink-Skill-${SKILL_NAME}.zip`,
    zipBuffer: buildZipBuffer(entries),
    certSha256: cfg.certSha256,
  };
}
