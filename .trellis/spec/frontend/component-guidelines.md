# Component Guidelines

> 组件 = 返回 DOM 节点的纯函数。无框架、无 JSX、无虚拟 DOM。

---

## Overview

- 每个组件文件导出一个 `render*` / `create*` 函数，**入参 `(data, options)`，返回 `HTMLElement`**。
- 交互通过 options 里的回调注入（`onSave`、`onDelete`、`onRerun`…），组件不 fetch、不订阅 store。
- DOM 构造统一用 `ui.js` 的 `el()`，不手写 HTML 字符串模板。

---

## 标准形态（模仿这个）

```js
import { el, escapeHtml, fmtBytes } from './ui.js';

export function renderExecCard(msg, { onRerun, onDelete, compact = false } = {}) {
  const wrap = el('div', { class: 'exec-card' });
  // ...纯构造逻辑
  const rerunBtn = el('button', { class: 'btn-ghost small', text: '重跑' });
  if (onRerun) rerunBtn.onclick = () => onRerun({ script: msg.data.script });
  wrap.appendChild(rerunBtn);
  return wrap;
}
```

### 规则

1. **options 对象带默认值**：`{ onSave, onDelete, compact = false } = {}`；回调可缺省（缺省时不渲染对应按钮）。
2. **返回节点，不自己 mount**：调用方决定插到哪、何时重建。
3. **可重入**：同一数据调用两次产生等价节点，不依赖外部状态、不产生副作用。
4. **数据只读**：组件不改 `msg` 对象；要变更走回调让上层处理。

---

## el() 与转义（安全核心）

```js
el('div', { class: 'bubble', text: msg.data?.text || '' })   // ✅ 文本走 text，自动安全
el('span', { html: escapeHtml(userInput) })                    // ⚠️ 仅在必须拼 HTML 时，先 escapeHtml
```

- **用户可控内容（消息文本、文件名、设备名、理由字段）一律 `text` 属性**，天然防 XSS。
- `innerHTML` 只允许两种场景：容器清空（`node.innerHTML = ''`）和构造后立即用 `escapeHtml` 包裹的静态模板。
- 任何 `innerHTML +=`、把用户内容直接拼进 `html` 都是 bug。

---

## 文案（COPY 表）

用户可见文案集中在 `ui.js` 的 `COPY`：

```js
export const COPY = {
  pickDevice: '请先在左侧选择一台设备',
  copyOk: (what = '') => (what ? `${what}已复制` : '已复制'),
};
```

- 新增/修改文案前先查 `docs/polish/research/copy-map.md`，避免同一语义多份措辞（R2/R7 打磨结论）。
- 文案要诚实：没送达就写「已暂存，待手机查看」，不伪装成功。
- 错误文案面向人（说明原因 + 下一步），错误码面向程序。

---

## 可复用原子（ui.js，先找再写）

| 原子 | 用途 |
|---|---|
| `el(tag, props, children)` | DOM 构造 |
| `escapeHtml(s)` | 转义 |
| `toast(message, type)` | 轻提示（info/error） |
| `pill(text, kind)` | 状态胶囊 |
| `collapsible(summaryText, contentNode, open)` | 折叠区块（新折叠 UI 优先用它） |
| `segmentedTabs(items, active, onChange)` | 分段选项卡 |
| `copyButton(getText)` | 复制按钮 |
| `fmtBytes / fmtTime / fmtDateTime / fmtAgo` | 格式化 |
| `emptyState(title, detail)` | 空态 |

---

## 列表与性能

- 长列表渲染保持 O(n) 单遍 `appendChild`；先 `box.innerHTML = ''` 清空再整块插入，不逐条 patch。
- 不引入虚拟滚动库；10k 消息量级靠「整块重建 + 浏览器原生滚动」扛住（改坏此平衡的改动需要 benchmark 佐证）。
- 事件绑定放在容器级或节点创建时，不要在 render 循环里 `addEventListener` 到 document。

---

## 禁止

- 组件内直接 `fetch` 或读写 `store.state`。
- 组件持有跨调用的可变模块级状态（折叠记忆之类由调用方管）。
- 手写 `document.createElement` 大段模板而不走 `el()`（散乱难查转义）。
- 用户内容不转义直接进 `innerHTML`/`html` 属性。
- 新造与 `ui.js` 原子重复的控件。
- 在组件里写死文案而不进 `COPY` 表。
