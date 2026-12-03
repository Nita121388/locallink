import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { sha256Hex } from '../src/auth.js';
import { buildAgentInstallZip } from '../src/agentPackager.js';

// 命令行一键新增设备并生成被控端“傻瓜式”离线安装 zip：
//   node scripts/pack-agent.js --label DESKTOP-S09MO6O [--out ./DESKTOP-S09MO6O.zip]
const args = process.argv.slice(2);
const getArg = (flag, fallback = '') => {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
};

const label = getArg('--label', 'Lab-PC-01');
const baseDir = getArg('--base-dir', 'C:\\primary\\project\\locallink');
const config = loadConfig(getArg('--config', ''));

const deviceId = crypto.randomUUID();
const deviceToken = crypto.randomBytes(32).toString('hex');
const tokenSha256 = sha256Hex(deviceToken);

// 写入服务端 config.json（仅存哈希）
const rawCfg = JSON.parse(fs.readFileSync(config.configPath, 'utf8'));
if (!Array.isArray(rawCfg.devices)) rawCfg.devices = [];
rawCfg.devices.push({ deviceId, label, tokenSha256 });
fs.writeFileSync(config.configPath, JSON.stringify(rawCfg, null, 2) + '\n', 'utf8');

const pkg = buildAgentInstallZip({
  config,
  deviceId,
  deviceToken,
  label,
  installBaseDir: baseDir,
});

const outPath = path.resolve(getArg('--out', pkg.filename));
fs.writeFileSync(outPath, pkg.zipBuffer);

console.log('=== 被控端一键安装包生成完成 ===');
console.log(`设备名称   : ${label}`);
console.log(`设备 ID    : ${deviceId}`);
console.log(`证书指纹   : ${pkg.certSha256}`);
console.log(`安装包路径 : ${outPath}`);
console.log('');
console.log('被控端操作：拷贝该 zip 解压后，直接双击「一键安装.bat」即可自动安装并上线。');
console.log('提示：若服务端当前已在运行，请通过 Web 界面按钮生成（可热生效免重启），或重启服务端加载新设备。');
