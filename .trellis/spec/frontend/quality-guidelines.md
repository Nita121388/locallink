# Quality Guidelines（前端）

> 门禁在 CI：`node --check` 全量 + Windows 端到端。浏览器行为靠 `tests/browser-check.mjs` / `personal-browser-check.mjs`。

---

## 门禁

```bash
# 语法（CI lint job 同款）
for f in web/*.js web/components/*.js; do node --check "$f"; done

# 真浏览器验收（需要本机 chromium，CHROME_PATH 可覆盖）
node tests/browser-check.mjs
node tests/personal-browser-check.mjs
```

- CI 只做语法检查，**不做前端单测**——浏览器行为靠 CDP 驱动真 chromium 的验收套件。
- 测试断言必须跟现网 UI 对齐：UI 改了就要同步改断言（F-17 教训：陈旧断言会让套件误报失败）。

---

## 修改前自查清单

- [ ] 用户可控内容全部走 `text` / `escapeHtml`？
- [ ] 文案进 `COPY` 表且查过 `copy-polish copy-map`？
- [ ] 状态变更走了 store 领域方法并 emit？
- [ ] 定时器/订阅有清理路径？
- [ ] SSE 与轮询同覆盖的数据做了竞态去重？
- [ ] 移动端（<=768px）表现检查过？触控目标 >=44px？
- [ ] 对比度 AA（4.5:1）？颜色用了 `:root` 变量？
- [ ] 无障碍：图标按钮有 `aria-label`/`title`？Esc 可关闭 overlay 并还原焦点？
- [ ] 零依赖：没有新增 import 第三方包、没有 CDN 引用？

---

## 浏览器验收套件约定

- 套件自起服务端（`createServerApp` + 随机端口 + 自签证书）+ 自起 chromium（CDP over WebSocket）。
- 断言既有交互链路（三栏布局 / 发文本 / CMD 执行 / ExecCard 折叠 / Skill 引导 / 审批流…）。
- 新增 UI 功能时：**先补一条验收用例再合**，参考 `tests/browser-check.mjs` 的 `check()` 计数模式（与后端测试同构）。
- 截图工具 `docs/polish/tools/shot.mjs` 可对 14 个场景出图，视觉回归用它肉眼比对。

---

## 风格

- 2 空格、单引号、分号、`const` 优先；函数声明用 `function`（便于调用点先于定义）。
- 文件顶部一段注释说明职责（每个文件都有，保持）。
- 命名：函数 `camelCase`，CSS 类 `kebab-case`，DOM id 查询走 `ui.js` 的 `$()`。
- 中英文：代码英文，注释与用户文案中文。

---

## 性能基线

- 10k 消息量级渲染不出现明显卡顿（`renderTimeline` 整块重建 + 原生滚动）。
- 不引入虚拟滚动/框架——引入前必须给 benchmark 数据。
- 图片缩略图用现成 preview 通道，不整图塞 DOM。

---

## 禁止模式

| 禁止 | 原因 |
|---|---|
| 用户内容未转义进 `innerHTML` | XSS |
| 组件里直接 fetch / 改 store | 职责越界 |
| 新增第三方依赖 / CDN 脚本 | 零构建零依赖是产品约束（内网可用性） |
| 改 state 不 emit | 视图静默失效 |
| `setInterval` 无清理 | 泄漏 |
| 静默吞错误（catch 后不提示不记） | 用户看到假成功（诚实文案原则） |
| 硬编码色值/字号 | 破坏 Design Token 体系 |
| 移动端触控目标 <44px | F-08 拍板 |
| 断言已不存在的 DOM 结构 | 套件误报（F-17） |
