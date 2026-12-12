/**
 * 消息批量聚合（web/grouping.js）纯函数验收
 * 设计：docs/design/2026-12-10-消息批量聚合组.md §9
 *
 * 用法：node tests/grouping-test.mjs（无 DOM、无服务端，纯函数直测）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
fs.rmSync(path.join(root, 'tmp', 'grouping-test'), { recursive: true, force: true });
fs.mkdirSync(path.join(root, 'tmp', 'grouping-test'), { recursive: true });

// Windows 绝对路径（E:\...）不能直接进 ESM 动态导入（ERR_UNSUPPORTED_ESM_URL_SCHEME），必须转 file:// URL
const { GROUP_GAP_MS, groupClassOf, groupTimeline, execGroupStatus, fileGroupStatus } = await import(
  pathToFileURL(path.join(root, 'web', 'grouping.js')).href
);

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log('  [OK] ' + name);
  } else {
    fail++;
    console.log('  [FAIL] ' + name + (detail ? ' -- ' + detail : ''));
  }
};

const msg = (kind, ts, opts = {}) => ({
  kind,
  msgId: `${kind}-${ts}-${Math.random().toString(36).slice(2, 8)}`,
  deviceId: opts.deviceId || 'work',
  direction: opts.direction || 'outbound',
  actor: opts.actor || 'me',
  sender: opts.sender || { id: opts.actor || 'me' },
  ts,
  status: opts.status || 'done',
  data: opts.data || (kind === 'exec' ? { shell: 'cmd', script: 'echo hi', exitCode: 0 } : {}),
});

console.log('\n[G1] 相邻小间隔（≤ 阈值）连续命令 → 1 个命令组');
{
  const items = groupTimeline([
    msg('exec', 0),
    msg('exec', 1000),
    msg('exec', 2000),
    msg('exec', 2500),
    msg('exec', 2900),
  ]);
  check('5 条 fast 命令 → 1 个 group', items.length === 1 && items[0].type === 'group' && items[0].msgs.length === 5);
  check('span 覆盖首尾', items[0]?.span.fromTs === 0 && items[0]?.span.toTs === 2900);
}

console.log('\n[G2] 阈值边界与切组');
{
  // 默认 3s：2900ms 可并入，3000ms 恰好等于阈值也可并入，>3000ms 切组
  check('GROUP_GAP_MS 默认 3000', GROUP_GAP_MS === 3000);
  let items = groupTimeline([msg('exec', 0), msg('exec', GROUP_GAP_MS)]);
  check('间隔 == 阈值仍并入同组', items.length === 1 && items[0].msgs.length === 2);
  items = groupTimeline([msg('exec', 0), msg('exec', GROUP_GAP_MS + 1)]);
  check('间隔 > 阈值切成两组', items.length === 2 && items.every((x) => x.type === 'single'));
  // 逐对比较（不是首尾跨度）：连续 2.9s 步进的 3 条，首尾 5.8s > 3s 仍应成组
  items = groupTimeline([msg('exec', 0), msg('exec', 2900), msg('exec', 5800)]);
  check('逐对比较：首尾跨度超阈值仍成组', items.length === 1 && items[0].msgs.length === 3);
}

console.log('\n[G3] 分组边界：文本隔断 / 不同发起人 / 不同方向 / 不同设备');
{
  let items = groupTimeline([msg('exec', 0), msg('text', 1000), msg('exec', 1500)]);
  check('文本隔断 → 3 个单项，命令不跨缝合', items.length === 3 && items.every((x) => x.type === 'single'));
  items = groupTimeline([msg('exec', 0, { actor: 'me' }), msg('exec', 500, { actor: 'device:x' })]);
  check('不同发起人不混组', items.length === 2 && items.every((x) => x.type === 'single'));
  items = groupTimeline([msg('exec', 0, { direction: 'outbound' }), msg('exec', 500, { direction: 'inbound' })]);
  check('不同 direction 不混组', items.length === 2);
  items = groupTimeline([msg('exec', 0), msg('exec', 500, { deviceId: 'other' })]);
  check('不同设备不混组', items.length === 2);
  // 隐藏/未知 kind 也必须参与判界（防止过滤后两端被错误缝合）
  items = groupTimeline([msg('exec', 0), msg('system', 500), msg('exec', 900)]);
  check('夹未知 kind（会被过滤）不得缝合两端', items.length === 3 && items.every((x) => x.type === 'single'));
}

console.log('\n[G4] file 与 image 二分：互不合并');
{
  const img = (ts) => msg('file', ts, { data: { filename: 'a.png', size: 100, mime: 'image/png' } });
  const file = (ts) => msg('file', ts, { data: { filename: 'b.zip', size: 200 } });
  check('groupClassOf 图片（扩展名）', groupClassOf(img(0)) === 'image');
  check('groupClassOf 图片（mime）', groupClassOf(msg('file', 0, { data: { filename: 'x', mime: 'image/jpeg' } })) === 'image');
  check('groupClassOf 普通文件', groupClassOf(file(0)) === 'file');
  check('groupClassOf 文本为 null', groupClassOf(msg('text', 0)) === null);
  const items = groupTimeline([img(0), img(500), file(1000), file(1500)]);
  check('同批图片+文件 → 两个组', items.length === 2 && items[0].kind === 'image' && items[1].kind === 'file');
  // 图片组 >9 张（九宫格语义在渲染层，这里只保证都进同组）
  const twelve = Array.from({ length: 12 }, (_, i) => msg('file', i * 100, { data: { filename: `${i}.jpg`, size: 50 } }));
  const r12 = groupTimeline(twelve);
  check('12 张连续图片 → 1 个图片组', r12.length === 1 && r12[0].msgs.length === 12);
}

console.log('\n[G5] 不成组降级：单条 / 组内删空');
{
  let items = groupTimeline([msg('exec', 0)]);
  check('单条命令 → single（视觉零变化）', items.length === 1 && items[0].type === 'single');
  // 组内删到剩 1 条：由调用方重算，这里验证重算结果降级
  const all = [msg('exec', 0), msg('exec', 500), msg('exec', 900)];
  const grouped = groupTimeline(all);
  check('3 条成 1 组', grouped.length === 1 && grouped[0].msgs.length === 3);
  const afterDelete = groupTimeline([all[0], all[2]]); // 删中间一条（重算）
  check('删除后重算：0 与 900 仍同组', afterDelete.length === 1 && afterDelete[0].msgs.length === 2);
  const afterDelete2 = groupTimeline([all[0]]);
  check('组只剩 1 条 → 降级 single', afterDelete2.length === 1 && afterDelete2[0].type === 'single');
}

console.log('\n[G6] senderKey 注入（app.js 传 senderOf(msg).id，纯函数不读全局）');
{
  const a = msg('exec', 0, { actor: 'x' });
  const b = msg('exec', 500, { actor: 'x' });
  const c = msg('exec', 900, { actor: 'y' });
  const items = groupTimeline([a, b, c], { senderKey: (m) => m.actor });
  check('自定义 senderKey 生效：x,x 成组，y 单独', items.length === 2 && items[0].msgs.length === 2 && items[1].type === 'single');
}

console.log('\n[G7] 组状态汇总（与 execCard/fileCard 状态语义同源）');
{
  const running = msg('exec', 0, { status: 'running' });
  const ok = msg('exec', 1, { status: 'done' });
  const err = msg('exec', 2, { status: 'error' });
  const timeout = msg('exec', 3, { status: 'done', data: { timedOut: true } });
  check('运行中优先展示', execGroupStatus([running, ok]).cls === 'run');
  check('失败计数含 timeout', execGroupStatus([ok, timeout, err]).text.includes('失败 2'));
  check('全部成功', execGroupStatus([ok, ok]).text === '✅ 成功 2');
  const f = (s) => msg('file', 0, { status: s, data: { filename: 'a.zip' } });
  check('文件传输中', fileGroupStatus([f('transferring'), f('done')]).cls === 'run');
  check('文件失败', fileGroupStatus([f('failed')]).cls === 'bad');
  check('文件全部就绪', fileGroupStatus([f('done'), f('ready')]).text === '✅ 2 项');
}

console.log('\n[G8] 性能：10k 混合消息全量分组 < 50ms');
{
  const big = Array.from({ length: 10000 }, (_, i) =>
    i % 5 === 0 ? msg('text', i * 400) : i % 7 === 0 ? msg('file', i * 400, { data: { filename: 'x.zip', size: 1 } }) : msg('exec', i * 400)
  );
  const t1 = performance.now();
  const items = groupTimeline(big);
  const ms = performance.now() - t1;
  check(`10k 条 < 50ms（实测 ${ms.toFixed(1)}ms，产出 ${items.length} 个渲染项）`, ms < 50 && items.length > 0);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
