import { computeServerCertSha256 } from './agentPackager.js';
import { buildPsBootPinStatements } from './installerCommon.js';

/**
 * Windows「双击即装」包装脚本生成（.cmd）
 *
 * 为什么需要它：让非工程用户不必打开 PowerShell、不必粘贴带一次性 token 的长命令。
 * 双击 → 校验服务端证书指纹下载 install.ps1 → 运行（免 UAC，私有 Node 落用户目录）。
 *
 * 约束：纯 ASCII，避免 cmd 代码页乱码；不使用 -EncodedCommand；
 *       不使用 ServerCertificateValidationCallback scriptblock（干净机 TLS 线程无 Runspace 必败）。
 */

const CRLF = String.fromCharCode(13) + String.fromCharCode(10);
const Q = String.fromCharCode(39); // '
const DQ = String.fromCharCode(34); // "

function safeCertSha256(config) {
  if (config.__certSha256) return String(config.__certSha256).toLowerCase();
  try {
    return computeServerCertSha256(config.tls.certPath);
  } catch {
    return '';
  }
}

export function buildPairInstallCmd({ config, installToken }) {
  const ps1Url = `${config.publicBaseUrl}/pair/${installToken}/install.ps1`;
  const certSha256 = safeCertSha256(config);

  const bootStatements = [
    `$ErrorActionPreference='Stop'`,
    `$ProgressPreference='SilentlyContinue'`,
    `$fp='${certSha256}'`,
    `$url='${ps1Url}'`,
    `$dst=$env:TEMP+'\\anydoor-install.ps1'`,
    ...(certSha256
      ? buildPsBootPinStatements()
      : [`[Net.ServicePointManager]::SecurityProtocol=3072`]),
    `(New-Object Net.WebClient).DownloadFile($url,$dst)`,
  ].join('; ');

  if (bootStatements.includes(DQ)) {
    throw new Error('pair install.cmd 引导脚本不得包含双引号');
  }

  const download =
    'powershell -NoProfile -ExecutionPolicy Bypass -Command ' + DQ + bootStatements + DQ;

  const lines = [
    '@echo off',
    'setlocal',
    'title AnyDoor Setup',
    'echo.',
    'echo   AnyDoor  -  one-click setup for this computer',
    'echo   --------------------------------------------------',
    'echo.',
    'set ' + DQ + 'PS1=%TEMP%\\anydoor-install.ps1' + DQ,
    'del /f /q ' + DQ + '%PS1%' + DQ + ' >nul 2>&1',
    'echo   Downloading installer (verifying server fingerprint)...',
    download,
    'if not exist ' + DQ + '%PS1%' + DQ + ' (',
    '  echo   [X] Download failed. Check network, proxy, or server certificate, then run again.',
    '  pause',
    '  exit /b 1',
    ')',
    'echo   Installing (this may take 1-3 minutes on first run)...',
    'powershell -NoProfile -ExecutionPolicy Bypass -File ' + DQ + '%PS1%' + DQ,
    'set ' + DQ + 'RC=%errorlevel%' + DQ,
    'del /f /q ' + DQ + '%PS1%' + DQ + ' >nul 2>&1',
    'echo.',
    'if ' + DQ + '%RC%' + DQ + '==' + DQ + '0' + DQ + ' (echo   [OK] Done. Opening AnyDoor...) else (echo   [X] Setup failed, exit code %RC%)',
    'pause',
    'endlocal',
    '',
  ];
  return lines.join(CRLF);
}
