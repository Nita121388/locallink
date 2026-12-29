/**
 * 设备小程序单元测试（PRD 12-12-device-apps / 验收 AC-1、AC-3、AC-4、AC-9 的纯逻辑部分）
 *
 * 覆盖：
 *   M. manifest 解析：id/name/run/timeout 缺省与边界、非法矩阵
 *   P. 参数校验：类型、必填、choice、超长、showIf、重复 id、上限
 *   S. 扫描：不存在目录、无 manifest、缺脚本、点目录忽略、排序
 *   R. prepareRun：env 映射、secret 脱敏、注入字符原样、必填缺失
 *
 * 用法：node tests/device-apps-unit.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_ID_RE,
  MAX_PARAMS,
  MAX_VALUE_LEN,
  parseManifest,
  pickRunScript,
  prepareRun,
  scanApps,
  toPublicApp,
  validateParams,
} from '../agent-node/src/apps.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const root = path.join(projectRoot, 'tmp', 'device-apps-unit');

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) {
    pass++;
    console.log(`[PASS] ${name}`);
  } else {
    fail++;
    console.log(`[FAIL] ${name}${detail ? `\n       ${detail}` : ''}`);
  }
}
const json = (obj) => JSON.stringify(obj);

// ---------------------------------------------------------------- M. manifest
console.log('=== M. manifest 解析 ===');

{
  const r = parseManifest('hello', json({ name: '打招呼' }));
  check('M1 最小清单通过', r.ok && r.app.id === 'hello' && r.app.name === '打招呼', json(r));
  check('M1 timeout 缺省 300', r.ok && r.app.timeoutSec === 300, r.ok ? String(r.app.timeoutSec) : r.reason);
  check('M1 confirm 缺省 false', r.ok && r.app.confirm === false, '');
}

{
  const r = parseManifest('build', json({ id: 'build', name: 'B', timeoutSec: 99999, confirm: true }));
  check('M2 timeout 上限 clamp 到 3600', r.ok && r.app.timeoutSec === 3600, r.ok ? String(r.app.timeoutSec) : r.reason);
  check('M2 confirm 透传', r.ok && r.app.confirm === true, '');
}

{
  const r = parseManifest('x', json({ id: 'y', name: 'n' }));
  check('M3 id 与目录名不一致被拒', !r.ok && /不一致/.test(r.reason), r.ok ? 'accepted' : r.reason);
}

{
  const bad = ['{', '[]', 'null', '"str"', '', '   '];
  const results = bad.map((t) => parseManifest('a', t));
  check('M4 非法 JSON / 非对象全部被拒', results.every((r) => !r.ok), json(results.map((r) => r.ok)));
}

{
  const r = parseManifest('noname', json({}));
  check('M5 name 必填', !r.ok && /name/.test(r.reason), r.ok ? 'accepted' : r.reason);
}

{
  const r = parseManifest('CamelCase', json({ name: 'x' }));
  check('M5b 目录名含大写时提示清晰', !r.ok && /目录名不能作为 id/.test(r.reason), r.ok ? 'accepted' : r.reason);
}

{
  const r = parseManifest('Bad_ID', json({ name: 'x' }));
  check('M6 大写 id 被拒', !r.ok, r.ok ? 'accepted' : r.reason);
  check('M6 APP_ID_RE 正例', APP_ID_RE.test('auto-package_1.0'), '');
}

{
  const big = JSON.stringify({ name: 'x', description: 'a'.repeat(70 * 1024) });
  const r = parseManifest('big', big);
  check('M7 超过 64KB 被拒', !r.ok && /65536|64KB|64 KB/.test(r.reason), r.ok ? 'accepted' : r.reason);
}

{
  // Windows 编辑器常写 BOM：必须能容错
  const withBom = '﻿' + json({ name: '带 BOM 的清单' });
  const r = parseManifest('bomapp', withBom);
  check('M9 manifest 带 UTF-8 BOM 仍可解析', r.ok && r.app.name === '带 BOM 的清单', r.ok ? '' : r.reason);
}

{
  const r = parseManifest('opt', json({ name: 'x', description: 'd', icon: '📦' }));
  const pub = r.ok ? toPublicApp(r.app) : null;
  check('M8 公开清单不含 run/runPath', pub && !('run' in pub) && !('runPath' in pub), json(pub));
  check('M8 公开清单含 icon', pub && pub.icon === '📦', '');
}

// ---------------------------------------------------------------- P. 参数
console.log('\n=== P. 参数校验 ===');

{
  const { params, problems } = validateParams([
    { id: 'who', label: '对谁说', type: 'string', required: true },
    { id: 'mode', label: '方式', type: 'choice', options: ['a', 'b'], default: 'a' },
    { id: 'pwd', label: '密码', type: 'secret' },
  ]);
  check('P1 三类参数都能通过', params.length === 3 && problems.length === 0, json({ params, problems }));
}

{
  const { params, problems } = validateParams([
    { id: '1bad', label: 'x' },
    { id: 'ok', label: 'y', type: 'nope' },
    { id: 'ch', type: 'choice', options: [] },
    { id: 'dup' },
    { id: 'dup' },
  ]);
  check('P2 非法项被丢弃并记录原因', params.length === 1 && params[0].id === 'dup', json({ params: params.map((p) => p.id) }));
  check('P2 原因条数', problems.length === 4, json(problems));
}

{
  const { params } = validateParams([{ id: 'ch', type: 'choice', options: ['x'], default: 'y' }]);
  check('P3 choice 默认值越界时丢弃 default', params.length === 1 && params[0].default === undefined, json(params));
}

{
  const many = Array.from({ length: MAX_PARAMS + 5 }, (_, i) => ({ id: `p${i}` }));
  const { params, problems } = validateParams(many);
  check('P4 参数数量超上限被截断', params.length === MAX_PARAMS, String(params.length));
  check('P4 有截断提示', problems.some((p) => /超过上限/.test(p)), json(problems));
}

{
  const { params } = validateParams([{ id: 'a', showIf: { id: 'b', equals: 'x' } }]);
  check('P5 showIf 保留', params[0]?.showIf?.id === 'b' && params[0].showIf.equals === 'x', json(params));
  const bad = validateParams([{ id: 'a', showIf: { id: '', equals: 'x' } }]);
  check('P5 非法 showIf 被忽略', bad.params[0] && !bad.params[0].showIf, json(bad.params));
}

// ---------------------------------------------------------------- S. 扫描
console.log('\n=== S. 目录扫描 ===');

fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });

// 合法：有 manifest + run.ps1
const okDir = path.join(root, 'hello');
fs.mkdirSync(okDir);
fs.writeFileSync(path.join(okDir, 'manifest.json'), json({ name: '打招呼' }));
fs.writeFileSync(path.join(okDir, 'run.ps1'), 'Write-Output hi');

// 合法：manifest 指定 run.cmd
const customDir = path.join(root, 'custom');
fs.mkdirSync(customDir);
fs.writeFileSync(path.join(customDir, 'manifest.json'), json({ name: '自定义', run: 'run.bat' }));
fs.writeFileSync(path.join(customDir, 'run.bat'), '@echo off');

// 非法：manifest 坏
const brokenDir = path.join(root, 'broken');
fs.mkdirSync(brokenDir);
fs.writeFileSync(path.join(brokenDir, 'manifest.json'), '{ nope');

// 非法：缺 run 脚本
const noRunDir = path.join(root, 'no-run');
fs.mkdirSync(noRunDir);
fs.writeFileSync(path.join(noRunDir, 'manifest.json'), json({ name: '缺脚本' }));

// 忽略：无 manifest
const plainDir = path.join(root, 'plain');
fs.mkdirSync(plainDir);
fs.writeFileSync(path.join(plainDir, 'readme.txt'), 'x');

// 忽略：点目录
const hiddenDir = path.join(root, '.hidden');
fs.mkdirSync(hiddenDir);
fs.writeFileSync(path.join(hiddenDir, 'manifest.json'), json({ name: 'hidden' }));
fs.writeFileSync(path.join(hiddenDir, 'run.ps1'), 'x');

{
  const { apps, invalid } = scanApps(root);
  check('S1 合法小程序被扫到', apps.length === 2, json(apps.map((a) => a.id)));
  check('S1 按 id 排序', apps.map((a) => a.id).join(',') === 'custom,hello', apps.map((a) => a.id).join(','));
  check('S1 带 runPath', apps.every((a) => typeof a.runPath === 'string' && a.runPath.length > 0), '');
  check('S2 坏清单进 invalid', invalid.some((i) => i.dir === 'broken'), json(invalid));
  check('S2 缺脚本进 invalid', invalid.some((i) => i.dir === 'no-run'), json(invalid));
  check('S3 无 manifest 的目录被忽略', !apps.some((a) => a.id === 'plain') && !invalid.some((i) => i.dir === 'plain'), '');
  check('S3 点目录被忽略', !apps.some((a) => a.id === '.hidden') && !invalid.some((i) => i.dir === '.hidden'), '');
}

{
  const r = scanApps(path.join(root, 'does-not-exist'));
  check('S4 目录不存在返回空集合', r.apps.length === 0 && r.invalid.length === 0, json(r));
  const r2 = scanApps('');
  check('S4 空路径返回空集合', r2.apps.length === 0, '');
}

{
  const picked = pickRunScript('/x', 'run.bat', ['run.bat']);
  check('S5 指定 run 命中', picked === path.join('/x', 'run.bat'), String(picked));
  check('S5 指定 run 未命中返回 null', pickRunScript('/x', 'run.bat', ['a.txt']) === null, '');
  check('S5 路径穿越被拒', pickRunScript('/x', '../evil.bat', ['../evil.bat']) === null, '');
  check('S5 缺省按平台优先（win32->run.ps1 / linux->run.sh）',
    pickRunScript('/x', '', ['run.sh', 'run.ps1'], 'win32') === path.join('/x', 'run.ps1') &&
    pickRunScript('/x', '', ['run.sh', 'run.ps1'], 'linux') === path.join('/x', 'run.sh') &&
    pickRunScript('/x', '', ['run.sh', 'run.ps1'], 'darwin') === path.join('/x', 'run.sh'),
    ''
  );
}

// ---------------------------------------------------------------- V. Manifest v2（version/kind/artifacts）
console.log('\n=== V. Manifest v2 增量校验 ===');
{
  const r = parseManifest('snap', json({
    name: '截图',
    version: '1.2.3-beta.1',
    kind: 'action',
    artifacts: { enabled: true, sendToChat: true, maxBytes: 1024 * 1024 },
  }));
  check('V1 合法 v2 清单通过', r.ok && r.app.version === '1.2.3-beta.1' && r.app.kind === 'action' && r.app.artifacts?.enabled === true, json(r));
  const pub = toPublicApp(r.app);
  check('V1 toPublicApp 透出 version/kind/artifacts', pub.version === '1.2.3-beta.1' && pub.kind === 'action' && pub.artifacts?.maxBytes === 1024 * 1024, json(pub));

  check('V2 非法 kind 被拒（不静默回退）', !parseManifest('snap', json({ name: 'x', kind: 'unknown' })).ok, '');
  check('V3 非法 version 被拒', !parseManifest('snap', json({ name: 'x', version: '1.0 bad!' })).ok, '');
  check('V4 artifacts 非对象被拒', !parseManifest('snap', json({ name: 'x', artifacts: true })).ok, '');
  check('V5 artifacts.enabled 非布尔被拒', !parseManifest('snap', json({ name: 'x', artifacts: { enabled: 'yes' } })).ok, '');
  check('V6 artifacts.maxBytes 过小被拒', !parseManifest('snap', json({ name: 'x', artifacts: { enabled: true, maxBytes: 100 } })).ok, '');
  check('V7 artifacts.maxBytes 过大被拒', !parseManifest('snap', json({ name: 'x', artifacts: { enabled: true, maxBytes: 999 * 1024 * 1024 } })).ok, '');
  const disabled = parseManifest('snap', json({ name: 'x', artifacts: { enabled: false } }));
  check('V8 artifacts.enabled=false 视为未启用', disabled.ok && !toPublicApp(disabled.app).artifacts, json(disabled));
}

// ---------------------------------------------------------------- R. prepareRun
console.log('\n=== R. prepareRun ===');

const app = {
  id: 'greet',
  name: '打招呼',
  params: [
    { id: 'who', label: '对谁说', type: 'string', required: true },
    { id: 'mode', label: '方式', type: 'choice', options: ['正式', '随意'], default: '正式' },
    { id: 'pwd', label: '密码', type: 'secret' },
    { id: 'upload', label: '上传', type: 'choice', options: ['不上传', '上传'] },
    { id: 'ftpPath', label: '路径', type: 'string', showIf: { id: 'upload', equals: '上传' } },
  ],
};

{
  const r = prepareRun(app, { who: '世界' });
  check('R1 必填满足即通过', r.ok === true, json(r));
  check('R1 env 带 LL_APP_ID / NAME', r.ok && r.env.LL_APP_ID === 'greet' && r.env.LL_APP_NAME === '打招呼', '');
  check('R1 参数映射为大写 env', r.ok && r.env.LL_APP_WHO === '世界', json(r.env));
  check('R1 echo 保留明文', r.ok && r.echo.who === '世界', json(r.echo));
}

{
  const r = prepareRun(app, { who: '世界', pwd: 'secret123' });
  check('R2 secret 进 env 但 echo 脱敏', r.ok && r.env.LL_APP_PWD === 'secret123' && r.echo.pwd === '***', json(r.echo));
}

{
  const r = prepareRun(app, {});
  check('R3 缺必填返回 E_BAD_REQ', !r.ok && r.code === 'E_BAD_REQ', json(r));
}

{
  const r = prepareRun(app, { who: 'x', mode: '非法' });
  check('R4 choice 越界被拒', !r.ok && r.code === 'E_BAD_REQ' && /可选范围/.test(r.msg), json(r));
}

{
  const r = prepareRun(app, { who: 'a'.repeat(MAX_VALUE_LEN + 1) });
  check('R5 超长值被拒', !r.ok && /4096/.test(r.msg), json(r));
}

{
  const evil = 'a & echo HACKED | ; $(whoami) "quoted" `tick`';
  const r = prepareRun(app, { who: evil });
  check('R6 注入字符原样进 env', r.ok && r.env.LL_APP_WHO === evil, r.ok ? r.env.LL_APP_WHO : json(r));
}

{
  const r = prepareRun(app, { who: 'x', unknown: 'y' });
  check('R7 未声明参数被忽略', r.ok && !('LL_APP_UNKNOWN' in r.env), json(r.env));
}

{
  const r = prepareRun(app, { who: 123 });
  check('R8 数字被转字符串', r.ok && r.env.LL_APP_WHO === '123', json(r.env));
}

{
  const r = prepareRun(app, null);
  check('R9 空 body 走必填校验', !r.ok && r.code === 'E_BAD_REQ', json(r));
}

// ---------------------------------------------------------------- 汇总
fs.rmSync(root, { recursive: true, force: true });
console.log('');
console.log(`Result: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
