# CLI 测试执行结果

> 执行时间：2026-12-09T14:40:35.997Z · 通过 39 / 失败 0 / 共 39

| ID | 类型 | 用例 | 结果 | 备注 |
|---|---|---|---|---|
| C-01 | 正 | ll doctor | ✅ | {"cli":"2.2.0","configPath":"/Users/nita/Primary/projects/locallink/tmp/cli-audit/config.json","node":"v26.3.0","defaultProfile":"lan","profiles":[{"profile":"lan","label":"内网","baseUrl":"https://127. |
| C-02 | 正 | ll info | ✅ | {"ok":true,"profiles":[{"profile":"lan","label":"内网","baseUrl":"https://127.0.0.1:63014","ok":true,"serverMode":"lan","personal":false,"certFingerprintShort":"C |
| C-04 | 正 | ll devices --json 多环境聚合 | ✅ | 5 台设备 |
| C-03 | 正 | ll whoami | ✅ |  |
| C-05 | 反 | 无配置文件时明确引导（E_NOCONFIG） | ✅ | ❌ 未找到 LocalLink 配置文件: /nonexistent/locallink-cli.json |
| C-06 | 正 | login --device --device-token（无 Agent 机器） | ✅ |  |
| C-15 | 正 | send-text | ✅ |  |
| C-20 | 正 | get-text 取回刚发的文本 | ✅ |  |
| C-18 | 反 | 不存在的设备名 | ✅ | ❌ 未找到设备: NO-SUCH-DEVICE（已探测环境: 内网、云端） |
| C-19 | 反 | send-text 缺参数给用法 | ✅ |  |
| C-16 | 正 | send-text --title | ✅ |  |
| C-21 | 正 | ls 白名单目录 | ✅ |  |
| C-23 | 反 | ls 越界路径被拒 | ✅ |  |
| C-24 | 正 | push 本地文件 | ✅ |  |
| C-27 | 正 | pull 下载并校验 sha256 | ✅ |  |
| C-29 | 反 | pull 不存在文件 | ✅ | ❌ 文件不存在: /Users/nita/Primary/projects/locallink/tmp/audit-cli-lan-60704/agent-1-inbox/no-such-file.txt |
| C-26 | 正 | push 同名文件默认 rename 不覆盖 | ✅ | 副本=push-audit (1).txt,push-audit.txt |
| C-31 | 正 | exec echo | ✅ |  |
| C-32 | 正 | exec 非零退出码透传 | ✅ |  |
| C-33 | 正 | exec --timeout 超时 | ✅ |  |
| C-34 | 反 | exec 到 receive-only 设备 | ✅ | ❌ 该机器当前为「仅收件」模式：请在它自己的网页上打开「允许远程执行」，或稍等自动回退后再试 |
| C-35 | 正 | history 列表 | ✅ |  |
| C-36 | 正 | history --offline 不联网 | ✅ | （本机离线缓存里没有匹配记录；在公司连上过服务端后才会产生缓存） |
| C-38 | 反 | history --clear 无 --yes 拒绝 | ✅ |  |
| C-39 | 正 | wake 离线设备（等待语义，不悬挂） | ✅ | {"ok":false,"code":"E_UNAVAILABLE","msg":"这台设备尚未上报网卡 MAC 地址，无法唤醒"} |
| C-40 | 正 | label 改名 | ✅ |  |
| C-42 | 正 | avatar --emoji | ✅ |  |
| C-43 | 正 | transfers 列表 | ✅ | {
  "ok": true,
  "transfers": [
    {
      "transferId": "tr-28786abf8662dd57",
      "deviceId":  |
| C-44 | 正 | storage 占用 | ✅ |  |
| C-45 | 正 | guests 名录 | ✅ |  |
| C-48 | 正 | device presence receive-only | ✅ | exit=0  |
| C-47a | 反 | device rm 不带 --yes 拒绝 | ✅ |  |
| C-49 | 正 | grant request（不等待） | ✅ | {"ok":true,"status":"pending","code6":"116743","requestIds":["6115ee75-73bc-4faf-9765-b25fc0ade136"],"targets":[{"requestId":"6115ee75-73bc-4faf-9765-b25fc0ade1 |
| C-50 | 正 | grant approve（owner 令牌） | ✅ | ✅ 已批准（grantId=2f54fc34-a64d-42ee-9d14-e05a215ff2c6） |
| C-51 | 正 | grant list | ✅ | exit=0  |
| C-54 | 正 | token request（不等待） | ✅ | {
  "ok": true,
  "status": "pending",
  "requestId": "ed8dacc1-30ae-462b-8be4-f99a04beedfb",
  "code6": "421693",
  "scopes": [
    "read"
  ],
  "days": 1
}
C |
| C-58 | 正 | 多 profile：同名命令按设备自动路由 | ✅ |  |
| C-56 | 反 | 假 token 立即 401（证书固定 + 鉴权） | ✅ |  |
| C-57 | 反 | 证书指纹不匹配必须失败（安全红线） | ✅ |  |
