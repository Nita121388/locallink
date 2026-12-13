# F-DEPLOY-02 · 生产服务端监听 443 而非 8100（与文档/配置预期不一致？待确认）

- 严重级：P3（信息/一致性）
- 状态：open（待确认是否为有意配置）
- 现象：cloudcone 上 `ss -tlnp` 只有 `0.0.0.0:443`（node pid）；`server/config.json` 里 port 字段需核对。
  部署前从开发机探测 `100.110.167.25:8100` 返回过 200（旧进程？），重启后仅 443。
- 影响：文档/脚本默认 `https://<host>:8100`；CLI 配置的 baseUrl 实际走 443（缺省端口），两者需统一口径。
- 建议：核对生产 config 的 port 与 publicBaseUrl，决定是「文档跟随生产」还是「生产跟随文档」；进 decisions.md。
