/**
 * Windows「双击即装」包装脚本生成（.cmd）
 *
 * 为什么需要它：让非工程用户不必打开 PowerShell、不必粘贴带一次性 token 的长命令。
 * 双击 → 自动 UAC 提权 → 下载 install.ps1 → 运行（ps1 内部再做证书指纹固定校验）。
 *
 * 约束：纯 ASCII，避免 cmd 代码页乱码；不使用 -EncodedCommand。
 */

const CRLF = String.fromCharCode(13) + String.fromCharCode(10);
const Q = String.fromCharCode(39); // '
const DQ = String.fromCharCode(34); // "

export function buildPairInstallCmd({ config, installToken }) {
  const ps1Url = `${config.publicBaseUrl}/pair/${installToken}/install.ps1`;

  const runAsAdmin =
    'powershell -NoProfile -Command ' +
    DQ +
    'Start-Process -FilePath ' +
    Q +
    '%~f0' +
    Q +
    ' -Verb RunAs' +
    DQ +
    ' >nul 2>&1';

  const download =
    'powershell -NoProfile -ExecutionPolicy Bypass -Command ' +
    DQ +
    '$ProgressPreference=' +
    Q +
    'SilentlyContinue' +
    Q +
    '; ' +
    '[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; ' +
    '[Net.ServicePointManager]::ServerCertificateValidationCallback={$true}; ' +
    'Invoke-WebRequest -UseBasicParsing -Uri ' +
    Q +
    ps1Url +
    Q +
    ' -OutFile ' +
    Q +
    '%PS1%' +
    Q +
    DQ;

  const lines = [
    '@echo off',
    'setlocal',
    'title AnyDoor Setup',
    'echo.',
    'echo   AnyDoor  -  one-click setup for this computer',
    'echo   --------------------------------------------------',
    'echo.',
    'net session >nul 2>&1',
    'if %errorlevel% neq 0 (',
    '  echo   Requesting administrator privileges...',
    '  ' + runAsAdmin,
    '  exit /b',
    ')',
    'set ' + DQ + 'PS1=%TEMP%\\anydoor-install.ps1' + DQ,
    'echo   Downloading installer...',
    download,
    'if not exist ' + DQ + '%PS1%' + DQ + ' (',
    '  echo   [X] Download failed. Check network or proxy, then run this file again.',
    '  pause',
    '  exit /b 1',
    ')',
    'echo   Installing (this may take 1-3 minutes)...',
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
