# F-DEPLOY-01 · deploy-cloudcone.sh 没有「更新部署」模式（已按用户指令更新过一次，脚本缺口待修）

- 严重级：P2（运维可用性，不影响线上功能）
- 状态：open（脚本能力缺口）/ 本次更新已手工完成
- 发现：2026-12-13 06:15 用户要求「部署到 cloudcone」（更新到 HEAD 74f48b4）

## 事实
1. `bash deploy/deploy-cloudcone.sh --apply` 在**已有安装**上会失败：`server/config.json` 存在但 `/tmp/locallink-cred.json` / `/tmp/locallink-cert.txt` 已不在（/tmp 清理），
   脚本提示 `FORCE_INIT=1`——那会**轮换主口令与全部设备 Token**，7 台设备全部掉线需重新加入。对线上是破坏性操作。
2. 本次实际执行的「更新」路径（= 脚本步骤 1/3/4 去掉初始化）：
   - `git archive HEAD server web skills agent-node deploy` → ssh 远端 `rm -rf server/src server/scripts web skills agent-node/src agent-node/install deploy` → 解包
   - `scp agent/bin/AnyDoorAgent.exe agent-manifest.json`
   - 远端 `npm install --omit=dev`（server + agent-node，均 up to date）
   - `cp -r skills/locallink ~/.agents/skills/locallink`（服务器本机 Skill 同步新 `roots` 子命令）
   - `systemctl --user restart locallink-server locallink-agent`
3. 部署后验证：443 HTTPS 200（本机与开发机）、`btn-locations`/`browse-locations`/`apps-view` 上新、cloudcone 与 my-work-cp 重连 online、`ll roots cloudcone` 返回收件箱 + 白名单 share。

## 建议修法（交马拉松/后续任务）
- `deploy-cloudcone.sh` 增加 `--update` 模式：跳过 init 与 Token 生成，只做代码同步 + npm + 重启 + 自检；`--apply` 保留给首次安装。
- 或把「更新」抽成 `deploy/anydoor.sh update`，与 `start/stop/status` 并列。
- 附带：`deploy/README.md` 补「已有安装如何升级」一节（当前只说三种首次场景）。
