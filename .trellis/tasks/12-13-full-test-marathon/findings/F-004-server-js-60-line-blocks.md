# F-004 server.js 12 个路由 handler 超 60 行，违反 backend 目录结构规则

- 严重级：P3（架构债，非功能缺陷）
- 状态：open（取舍已列 D-001，等用户评审是否本马拉松内重构）
- 证据：`node -e` 路由间距扫描（99 条注册）；`.trellis/spec/backend/directory-structure.md` L69：「任何超过 ~60 行的业务逻辑必须抽到独立模块，server.js 里只留胶水」。
- 违规块（相邻注册间距 > 60 行，含 handler 主体）：
  | 起点 | 行数 | 路由 |
  |---|---|---|
  | L974 | 77 | GET /pair/:token |
  | L1273 | 95 | GET /api/auth/me |
  | L1537 | 146 | POST /api/devices/self-enroll |
  | L1683 | 76 | POST /api/devices/:fromId/merge-into/:toId |
  | L1818 | 188 | POST /api/devices/provision |
  | L2085 | 67 | GET /api/tokens |
  | L2458 | 70 | POST /api/devices/:id/text |
  | L2547 | 150 | POST /api/devices/:id/exec |
  | L2723 | 168 | POST /api/devices/:id/apps/:appId/run |
  | L3116 | 153 | POST /api/devices/:id/upload |
  | L3408 | 69 | DELETE /api/devices/:id/messages/:msgId |
  | L3477 | 80 | DELETE /api/devices/:id/messages |
- 另：web/app.js 5339 行单文件（前端同类债）。
- 建议（不自行实施）：按先例（transferManager / grants 已抽模块）逐块抽取；每抽一块跑相关套件回归。风险在于 exec/upload/apps 是热路径，建议单独排任务而非马拉松内顺手改。
