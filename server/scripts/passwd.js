#!/usr/bin/env node
/**
 * 服务器端账号管理（忘记密码的终极兜底，走 SSH 即可，不依赖网页状态）
 *
 * 用法：
 *   npm run passwd -- --list
 *   npm run passwd -- --user admin --password 'NewPassw0rd'
 *   npm run passwd -- --user admin                      # 随机生成新密码
 *   npm run passwd -- --add alice --password 'Init1234' # 新建账号
 *   npm run passwd -- --add alice --admin
 *   npm run passwd -- --user admin --recovery-only  # 只补发恢复码，不改密码（推荐给老账号）
 *
 * 说明：与网页端共用同一份 config.json（users[] + legacy admin 同步），改完立即生效，
 * 且会让该账号旧会话立即失效（passwordUpdatedAt 参与会话校验）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuthManager, hashPasswordScrypt } from '../src/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const configPath = path.resolve(
  process.env.LOCALLINK_CONFIG || path.join(__dirname, '..', 'config.json')
);

if (!fs.existsSync(configPath)) {
  console.error(`找不到配置文件: ${configPath}`);
  process.exit(1);
}

const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const config = {
  configPath,
  admin: raw.admin || {},
  auth: raw.auth || {},
  users: Array.isArray(raw.users) ? raw.users : [],
  apiTokens: Array.isArray(raw.apiTokens) ? raw.apiTokens : [],
  devices: Array.isArray(raw.devices) ? raw.devices : [],
};
const auth = new AuthManager(config);

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const has = (name) => argv.includes(name);

const ok = (msg) => console.log(`\x1b[32m✔\x1b[0m ${msg}`);
const warn = (msg) => console.log(`\x1b[33m!\x1b[0m ${msg}`);

function printUsers() {
  const users = auth.listUsers();
  if (!users.length) {
    console.log('（还没有任何账号，可用 --add <用户名> --password <密码> 创建）');
    return;
  }
  console.log('账号列表：');
  for (const u of users) {
    const scopes = (u.scopes || []).join(',');
    console.log(
      `  - ${u.username.padEnd(16)} scopes=${scopes.padEnd(20)} 恢复码=${u.hasRecovery ? '有' : '无'}  创建=${new Date(u.createdAt || Date.now()).toLocaleString('zh-CN', { hour12: false })}`
    );
  }
}

function randomPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < 14; i++) s += chars[crypto.randomInt(chars.length)];
  return s;
}

try {
  if (has('--list') || argv.length === 0) {
    printUsers();
    if (argv.length === 0) {
      console.log('\n用法: npm run passwd -- --user <用户名> [--password <新密码>] [--add <新用户>] [--admin] [--list]');
    }
    process.exit(0);
  }

  if (has('--add')) {
    const username = flag('--add');
    const password = flag('--password') || randomPassword();
    const scopes = has('--admin') ? ['admin'] : ['read', 'transfer'];
    const { recoveryCode } = auth.createUser({ username, password, scopes });
    ok(`已创建账号 ${username}（scopes=${scopes.join(',')}）`);
    console.log(`   密码    : ${password}`);
    console.log(`   恢复码  : ${recoveryCode}`);
    console.log('   ↑ 只显示这一次，请立即保存（忘记密码时可在网页「忘记密码」里用它重设）');
    process.exit(0);
  }

  const username = flag('--user');
  if (!username) {
    console.error('缺少 --user <用户名>（或用 --add <用户名> 新建）');
    process.exit(1);
  }
  if (!auth.getUser(username)) {
    console.error(`账号不存在: ${username}（可用 --list 查看，或 --add 新建）`);
    process.exit(1);
  }

  if (has('--recovery-only')) {
    // 只补发恢复码，不动密码（老账号第一次接入时最安全的做法）
    const user = auth.getUser(username);
    const recoveryCode = AuthManager.generateRecoveryCode();
    const { salt, hash } = hashPasswordScrypt(AuthManager.normalizeRecoveryCode(recoveryCode));
    user.recovery = { salt, hash, createdAt: Date.now() };
    auth._persistConfig();
    ok(`已为 ${username} 补发恢复码（密码未改动）`);
    console.log(`   恢复码  : ${recoveryCode}`);
    console.log('   ↑ 只显示这一次。忘记密码时在网页「忘记密码」里用它重设。');
    process.exit(0);
  }

  const password = flag('--password') || randomPassword();
  const recoveryCode = auth.adminResetPassword(username, password);
  ok(`已重置 ${username} 的密码`);
  console.log(`   新密码  : ${password}`);
  console.log(`   新恢复码: ${recoveryCode}`);
  console.log('   ↑ 只显示这一次。旧密码与旧会话立即失效。');
} catch (err) {
  console.error(`失败: ${err.message}`);
  process.exit(1);
}
