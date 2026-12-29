/**
 * 统一「你 / 我 / 文件收发」观看者视角纯函数单测
 *
 * 覆盖规则：
 *   - 1A：CLI/AI Token、访客、其他设备统一居左并展示真实身份（text/file/exec/group 不再左右横跳）
 *   - 2A：从他人设备 X 拉取/下载的文件排左侧，文案明确标明来源与拉取人
 *   - 接收方本机视角：别人发给本机的文件显示「本机已接收」+ ⬇（不再说「对方已接收」）
 *   - inbound-local：看他人设备时显示「X 放入收件箱」+ ⬇ + 保存到本机；看本机时排右侧「本机放入收件箱」+ 📤
 *   - execCard 头部与脚注称谓完全一致（绝不出现头上 skill-fwca、脚下 我）
 */

import {
  describeExecPerspective,
  describeFilePerspective,
  describeGroupSender,
  fileDirectionOf,
  isMineSender,
  messageSide,
  senderDisplayLabel,
} from '../web/perspective.js';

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

const ME_DEV_ID = 'dev-me-1111';
const REMOTE_DEV_ID = 'dev-smart-2222';
const ME_ID = `device:${ME_DEV_ID}`;

const SENDER_ME = { id: ME_ID, kind: 'device', name: 'mzh-work-cp', trust: 'device' };
const SENDER_CLI = { id: 'token:skill-fwca', kind: 'bot', name: 'skill-fwca', trust: 'token' };
const SENDER_GUEST = { id: 'guest:g-abc', kind: 'user', name: '路过同事', trust: 'guest' };
const SENDER_REMOTE = { id: `device:${REMOTE_DEV_ID}`, kind: 'device', name: 'smart-ipc', trust: 'device' };

const ctxRemote = {
  myId: ME_ID,
  deviceId: REMOTE_DEV_ID,
  deviceName: 'smart-ipc',
  isSelfRoom: false,
  isGuest: false,
};

const ctxSelf = {
  myId: ME_ID,
  deviceId: ME_DEV_ID,
  deviceName: 'mzh-work-cp',
  isSelfRoom: true,
  isGuest: false,
};

console.log('\n[1] 规则 1A：严格身份对齐（CLI/访客不再左右横跳，命令头脚称谓一致）');
{
  const cliFile = {
    msgId: 'm1',
    deviceId: REMOTE_DEV_ID,
    kind: 'file',
    direction: 'outbound',
    actor: 'token:skill-fwca',
    sender: SENDER_CLI,
    status: 'done',
    data: { transferDirection: 'upload', transferStatus: 'completed', filename: 'deploy.ps1', transferId: 't1' },
  };
  const cliExec = {
    msgId: 'm2',
    deviceId: REMOTE_DEV_ID,
    kind: 'exec',
    direction: 'outbound',
    actor: 'token:skill-fwca',
    sender: SENDER_CLI,
    status: 'running',
    data: { shell: 'powershell', script: 'deploy.ps1' },
  };
  const cliText = {
    msgId: 'm3',
    deviceId: REMOTE_DEV_ID,
    kind: 'text',
    direction: 'outbound',
    actor: 'token:skill-fwca',
    sender: SENDER_CLI,
    data: { text: 'hello' },
  };
  const guestFile = {
    msgId: 'm4',
    deviceId: REMOTE_DEV_ID,
    kind: 'file',
    direction: 'outbound',
    actor: 'guest:g-abc',
    sender: SENDER_GUEST,
    status: 'done',
    data: { transferDirection: 'upload', transferStatus: 'completed', filename: 'note.txt' },
  };

  check('CLI 上传文件排左侧', messageSide(cliFile, SENDER_CLI, ctxRemote) === 'left');
  check('CLI 执行命令排左侧', messageSide(cliExec, SENDER_CLI, ctxRemote) === 'left');
  check('CLI 发文本排左侧', messageSide(cliText, SENDER_CLI, ctxRemote) === 'left');
  check('访客上传文件排左侧', messageSide(guestFile, SENDER_GUEST, ctxRemote) === 'left');

  const execView = describeExecPerspective(cliExec, SENDER_CLI, ctxRemote);
  check('CLI 命令头部写「skill-fwca 发起」', execView.ownerText === 'skill-fwca 发起', execView.ownerText);
  check('CLI 命令脚注写「skill-fwca (CLI)」而非「我」', execView.footActor === 'skill-fwca (CLI)', execView.footActor);

  const myExec = { ...cliExec, actor: ME_ID, sender: SENDER_ME };
  const myExecView = describeExecPerspective(myExec, SENDER_ME, ctxRemote);
  check('我发起的命令排右侧', myExecView.side === 'right');
  check('我发起的命令头脚都写「我」', myExecView.ownerText === '我' && myExecView.footActor === '我');

  const cliFileView = describeFilePerspective(cliFile, SENDER_CLI, ctxRemote);
  check('看他人设备时上传完成写「smart-ipc 已接收」', cliFileView.state.label === 'smart-ipc 已接收', cliFileView.state.label);
  check('CLI 文件脚注写「skill-fwca (CLI)」', cliFileView.footActor === 'skill-fwca (CLI)', cliFileView.footActor);
  check('旁观他人上传文件（有 transferId）提供「保存副本」', cliFileView.saveAction?.type === 'transfer', JSON.stringify(cliFileView.saveAction));
}

console.log('\n[2] 接收方本机视角（我在本机窗口看自己收到的文件）');
{
  const incomingToMe = {
    msgId: 'm5',
    deviceId: ME_DEV_ID,
    kind: 'file',
    direction: 'outbound',
    actor: 'token:skill-fwca',
    sender: SENDER_CLI,
    status: 'done',
    data: { transferDirection: 'upload', transferStatus: 'completed', filename: 'report.zip' },
  };
  const v = describeFilePerspective(incomingToMe, SENDER_CLI, ctxSelf);
  check('别人/CLI 发给本机的文件排左侧', v.side === 'left');
  check('别人/CLI 发给本机的文件图标为 ⬇', v.icon === '⬇', v.icon);
  check('别人/CLI 发给本机的文件状态为「本机已接收」（非「对方已接收」）', v.state.label === '本机已接收', v.state.label);

  const incomingRunning = {
    ...incomingToMe,
    status: 'running',
    data: { transferDirection: 'upload', transferStatus: 'transferring', filename: 'big.bin' },
  };
  const vr = describeFilePerspective(incomingRunning, SENDER_CLI, ctxSelf);
  check('别人发给本机的传输中状态为「本机接收中」', vr.state.label === '本机接收中', vr.state.label);

  const selfToSelf = {
    ...incomingToMe,
    actor: ME_ID,
    sender: SENDER_ME,
  };
  const vs = describeFilePerspective(selfToSelf, SENDER_ME, ctxSelf);
  check('自己发给本机的文件排右侧', vs.side === 'right');
  check('自己发给本机的文件完成状态为「本机已接收」', vs.state.label === '本机已接收', vs.state.label);
}

console.log('\n[3] 规则 2A：从目标设备拉取/下载的文件（download）');
{
  const myPullReady = {
    msgId: 'm6',
    deviceId: REMOTE_DEV_ID,
    kind: 'file',
    direction: 'inbound',
    actor: ME_ID,
    sender: SENDER_ME,
    status: 'ready',
    data: { transferDirection: 'download', transferStatus: 'ready', transferId: 't-dl-1', filename: 'log.txt' },
  };
  const v = describeFilePerspective(myPullReady, SENDER_ME, ctxRemote);
  check('我从 smart-ipc 拉取的文件排左侧（2A）', v.side === 'left', v.side);
  check('拉取就绪状态含来源「来自 smart-ipc」', v.state.label === '待保存到本机 · 来自 smart-ipc', v.state.label);
  check('拉取就绪提供保存到本机动作', v.saveAction?.type === 'transfer', JSON.stringify(v.saveAction));

  const cliPullDone = {
    ...myPullReady,
    actor: 'token:skill-fwca',
    sender: SENDER_CLI,
    status: 'done',
    data: { transferDirection: 'download', transferStatus: 'completed', transferId: 't-dl-2', filename: 'log.txt' },
  };
  const vc = describeFilePerspective(cliPullDone, SENDER_CLI, ctxRemote);
  check('CLI 从 smart-ipc 拉取排左侧', vc.side === 'left');
  check('CLI 拉取完成文案标明拉取人与来源', vc.state.label === '由 skill-fwca 从 smart-ipc 拉取', vc.state.label);

  const selfPulledByCli = describeFilePerspective({ ...cliPullDone, deviceId: ME_DEV_ID }, SENDER_CLI, ctxSelf);
  check('在本机窗口看到 CLI 拉走本机文件：排左侧 + 📤 + 「已被 skill-fwca 拉取」',
    selfPulledByCli.side === 'left' && selfPulledByCli.icon === '📤' && selfPulledByCli.state.label === '已被 skill-fwca 拉取',
    JSON.stringify(selfPulledByCli));
}

console.log('\n[4] 设备本地放入收件箱（inbound-local）与手机暂存（mobileStaged）');
{
  const remoteInbox = {
    msgId: 'm7',
    deviceId: REMOTE_DEV_ID,
    kind: 'file',
    direction: 'inbound',
    actor: `device:${REMOTE_DEV_ID}`,
    sender: SENDER_REMOTE,
    status: 'done',
    data: { transferDirection: 'inbound-local', inboundLocal: true, filename: 'dump.dmp', finalPath: 'C:\\inbox\\dump.dmp' },
  };
  check('fileDirectionOf 正确识别 inbound-local', fileDirectionOf(remoteInbox) === 'inbound-local');
  const vr = describeFilePerspective(remoteInbox, SENDER_REMOTE, ctxRemote);
  check('看他人设备：inbound-local 排左侧 + ⬇', vr.side === 'left' && vr.icon === '⬇');
  check('看他人设备：状态写「smart-ipc 放入收件箱」', vr.state.label === 'smart-ipc 放入收件箱', vr.state.label);
  check('看他人设备：直接提供 pull-remote 保存按钮', vr.saveAction?.type === 'pull-remote', JSON.stringify(vr.saveAction));

  const guestView = describeFilePerspective(remoteInbox, SENDER_REMOTE, { ...ctxRemote, isGuest: true });
  check('访客看 inbound-local 不给 pull-remote 按钮', guestView.saveAction === null);

  const selfInbox = describeFilePerspective({ ...remoteInbox, deviceId: ME_DEV_ID, sender: SENDER_ME }, SENDER_ME, ctxSelf);
  check('看本机：inbound-local 排右侧 + 📤 + 「本机放入收件箱」',
    selfInbox.side === 'right' && selfInbox.icon === '📤' && selfInbox.state.label === '本机放入收件箱' && selfInbox.saveAction === null,
    JSON.stringify(selfInbox));

  const mobileFile = {
    msgId: 'm8',
    deviceId: REMOTE_DEV_ID,
    kind: 'file',
    direction: 'outbound',
    actor: ME_ID,
    sender: SENDER_ME,
    status: 'done',
    data: { filename: 'photo.png', mobileStaged: true },
  };
  const vm = describeFilePerspective(mobileFile, SENDER_ME, ctxRemote);
  check('手机暂存文件使用 mobile 保存通道', vm.saveAction?.type === 'mobile', JSON.stringify(vm.saveAction));
}

console.log('\n[5] 聚合组标题与称谓辅助');
{
  const grpExecCli = { kind: 'exec', msgs: [{ kind: 'exec', direction: 'outbound', sender: SENDER_CLI }] };
  const grpFileMe = { kind: 'file', msgs: [{ kind: 'file', direction: 'outbound', sender: SENDER_ME, data: { transferDirection: 'upload' } }] };
  const grpFileCli = { kind: 'file', msgs: [{ kind: 'file', direction: 'outbound', sender: SENDER_CLI, data: { transferDirection: 'upload' } }] };
  const grpDlMe = { kind: 'file', msgs: [{ kind: 'file', direction: 'inbound', sender: SENDER_ME, data: { transferDirection: 'download' } }] };
  const grpLocal = { kind: 'file', msgs: [{ kind: 'file', direction: 'inbound', sender: SENDER_REMOTE, data: { transferDirection: 'inbound-local' } }] };

  check('命令组标题：skill-fwca 发起', describeGroupSender(grpExecCli, SENDER_CLI, ctxRemote) === 'skill-fwca 发起');
  check('文件组标题（我上传）：我发送', describeGroupSender(grpFileMe, SENDER_ME, ctxRemote) === '我发送');
  check('文件组标题（CLI 上传）：skill-fwca 发送', describeGroupSender(grpFileCli, SENDER_CLI, ctxRemote) === 'skill-fwca 发送');
  check('文件组标题（我拉取）：我从 smart-ipc 拉取', describeGroupSender(grpDlMe, SENDER_ME, ctxRemote) === '我从 smart-ipc 拉取');
  check('文件组标题（设备放入）：smart-ipc 放入', describeGroupSender(grpLocal, SENDER_REMOTE, ctxRemote) === 'smart-ipc 放入');
  check('isMineSender 严格区分自己与 CLI', isMineSender(SENDER_ME, ME_ID) && !isMineSender(SENDER_CLI, ME_ID));
  check('裸 UUID 发件人名兜底为设备名', senderDisplayLabel({ id: `device:${REMOTE_DEV_ID}`, name: 'e46a55e2-5afb-4744-9b8d-f844b4822ea0' }, ctxRemote) === 'smart-ipc');
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exit(1);
