# LocalLink agent-node

跨平台低功耗被控端（macOS / Linux，Node >= 22，仅依赖 `ws`）。设计文档：`01-设计/09-个人公网多端互联与双环境切换设计-v1.md`。

## 运行

```bash
cd agent-node && npm install --omit=dev --registry=https://registry.npmmirror.com
node src/index.js --config ~/.locallink/agent-node/config.json          # 运行全部 Profile
node src/index.js --config ... --profile personal                        # 只运行一个 Profile
```

## 配置（单 Profile 向后兼容 / 多 Profile）

```json
{
  "defaultProfile": "personal",
  "profiles": {
    "personal": {
      "label": "我的云端",
      "baseUrl": "https://103.232.95.102:8100",
      "certSha256": "<服务端证书指纹>",
      "deviceId": "...", "deviceToken": "...",
      "platform": "linux", "lanGroup": "cloudcone", "powerMode": "always-on",
      "presence": "receive-only",
      "inboxDir": "~/.locallink/inbox/personal",
      "allowedRoots": ["~/.locallink/inbox/personal"],
      "logsDir": "~/.locallink/logs",
      "cacheDir": "~/.locallink/cache/personal",
      "offlineCache": true,
      "connectPolicy": "always"
    }
  }
}
```

- `connectPolicy`: `always`（默认）| `pauseWhenWorkOnline`（检测到 `work` Profile 在线时自动挂起本通道，回家自动恢复）。
- 旧式单配置（`serverWssUrl` + `pinnedCertSha256[]`）自动包装为名为 `default` 的 Profile。

## 能力

- 协议闭环：`hello`（上报 `platform/macAddresses/lanGroup/powerMode`）、`ping/pong`、`text.set/get`、
  `file.list/pull/push/move/cancel`、`exec.run`（bash/zsh/sh，超时杀进程组，单流 512KB 截断）、
  `presence.set/get`、`storage.stat/clean`、`wol.send`（dgram 广播 102 字节 Magic Packet）、`system.uninstall`；
- `127.0.0.1:8137-8146` identity 自证（同机浏览器免登，NAT 免疫）；
- 离线指数退避 `3s → 10s → 30s → 60s → 300s`；每 15s 只做一次极轻量本机检查，检测到网卡集合变化立即重连；
- `fs.watch` 内核事件监听收件箱（严禁 `fs.watchFile` 轮询），变更上报 `inbox.inbound`；
- 电源策略：`battery-friendly`（默认，仅传输/执行期 `caffeinate -i`）/ `always-on`（macOS 插电 `caffeinate -s`，切电池自动释放）；
- 本机只读离线缓存 `cache/<profile>/messages.jsonl`：只落本机磁盘，没有任何代码把它发往其他 Profile。

## 托管模板

- macOS：`install/com.locallink.agent.plist`（`ProcessType=Background`）→ `~/Library/LaunchAgents/`
- Linux：`install/locallink-agent.service`（`systemd --user`）→ `~/.config/systemd/user/`
