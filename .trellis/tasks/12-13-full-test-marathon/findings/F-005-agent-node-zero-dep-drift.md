# F-005 PRINCIPLES「agent-node 零依赖」与现实不符（ws 自始就是运行时依赖）

- 严重级：P3（文档/原则文本漂移）
- 状态：open（文本修正留给用户）
- 证据：agent-node/package.json `dependencies: { ws: ^8.18.0 }`；agent-node/src/agent.js:7 `import WebSocket from 'ws'`；git log --follow 显示引入 agent-node 的首个提交（9ba8c2f）即带 ws。
- 分析：agent-node 作为 WS 客户端需要 `rejectUnauthorized:false + secureConnect 阶段指纹复核`（tls.js 的证书固定方案），Node 22 内置 WebSocket 不暴露该粒度 TLS 控制，故 ws 依赖技术上是必要的。真实约束是「零构建、零打包器」——server 侧 deviceHub 同样用 ws（WebSocketServer）。
- 建议：PRINCIPLES §11 的表述改为「agent-node 除 ws 外零依赖（零构建/零打包器）」，或去掉「agent-node 零依赖」字样；不改代码。
