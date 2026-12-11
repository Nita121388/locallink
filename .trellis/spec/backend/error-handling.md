# Error Handling

> 统一错误信封 + `E_*` 错误码。前端、CLI（`ll.mjs`）、测试都依赖这套契约。

---

## Overview

- 所有 JSON API 返回统一信封：成功 `{ ok: true, ... }`，失败 `{ ok: false, code: 'E_XXX', msg: '人话' }`。
- `code` 是**稳定契约**，用于程序判断（CLI exit code、前端分支、测试断言）；`msg` 是**给人看的中文文案**，可改。
- 不向前端暴露堆栈、内部路径、SQL/文件系统细节。
- 错误在**做任何副作用之前**快速失败（校验前置）。

---

## 标准形态

```js
// 400：请求本身有问题
if (!label) return res.status(400).json({ ok: false, code: 'E_BAD_REQ', msg: '缺少设备名' });

// 403：有身份但没权限
return res.status(403).json({ ok: false, code: 'E_DENY', msg: '仅管理员可以执行此操作' });

// 404 / 410：对象不存在 / 已过期
return res.status(410).json({ ok: false, code: 'E_EXPIRED', msg: '校验码已过期或已使用，请重新发起认证' });

// 429：限流/锁定，附带重试信息
res.status(429).json({ ok: false, code: 'E_LIMIT', msg: '已临时锁定，请稍后再试', retryAfterSec });
```

> 401 的语义：**没有有效身份**；403 的语义：**身份有效但权限不足**。不要混用。

---

## 错误码目录（新增前先查重）

| code | HTTP | 语义 |
|---|---|---|
| `E_BAD_REQ` | 400 | 参数缺失/非法/超长（类型不对、空字符串、枚举越界） |
| `E_AUTH` | 401 | 未登录 / 会话失效 / 凭据错误 |
| `E_DENY` | 403 | 权限不足 |
| `E_DENY_DEVICE` | 403 | 设备身份被拒（未配对、被吊销） |
| `E_NOFILE` | 404 | 对象不存在（含「当前模式不支持该能力」的历史用法） |
| `E_NODEVICE` | 404 | 设备不存在 |
| `E_EXPIRED` | 410 | 会话/加入码/申请已过期或被使用 |
| `E_EXISTS` | 409 | 重名 / 重复申请 |
| `E_STATUS` | 409 | 状态机不允许（已审批又批、已结束又取消） |
| `E_LIMIT` | 429 | 限流 / 登录锁定 / 并发上限 |
| `E_OFFLINE` | 409 | 目标设备离线 |
| `E_TIMEOUT` / `E_UNAVAILABLE` / `E_BUSY` | 503 | 执行超时 / 依赖未就绪 / 忙 |
| `E_FILE` / `E_FILES` | 400/413 | 文件非法 / 体积超限 |
| `E_SCOPES` | 403 | 申请的动作超出可授予上限 |
| `E_SELF_APPROVE` | 403 | 不能审批自己的申请 |
| `E_COOLDOWN` | 429 | 操作过频 |
| `E_CANCELED` | 409 | 已取消 |
| `E_INTERNAL` | 500 | 兜底：任何未分类异常 |

> 说明：`E_NOFILE` 历史上既表示「文件不存在」也表示「当前模式不支持」，语义已污染。**新代码请用 `E_NODEVICE` / `E_UNAVAILABLE` / `E_STATUS`，不要再新增 `E_NOFILE` 用法**（2026-12-11 复核：label-history 路由初稿用了 `E_NOFILE` 被 check 拦下，已改 `E_NODEVICE`——照抄设计文档也容易踩）（重命名属专项任务，见 `audit/2026-12-10/03-findings/FIXES.md` F-04）。

---

## 内部错误对象

需要跨模块传递带码错误时，用 `auth.js` 的 `codedError` 模式，而不是抛裸字符串：

```js
const codedError = (code, msg) => {
  const err = new Error(msg);
  err.code = code;
  return err;
};
```

调用方统一转换，**不泄漏 stack**：

```js
try {
  const result = await doThing();
  if (!result.ok) return res.status(result.status).json({ ok: false, code: result.code, msg: result.msg });
} catch (err) {
  return res.status(500).json({ ok: false, code: err.code || 'E_INTERNAL', msg: err.message });
}
```

---

## 校验规则（D-02/03/04 拍板结论，务必遵守）

1. **不静默截断**：超长输入直接 400（`E_BAD_REQ`），不要 `slice(0, 200)` 之后当成功。理由字段上限 200 字。
2. **类型严格**：非字符串、空串、`null` 一律 `E_BAD_REQ`，不要靠隐式转换兜住。
3. **枚举严格**：非法枚举值 400，不要静默回退默认值。
4. **路径严格**：上传路径拒绝 UNC、盘符、绝对路径、`..` 目录段（两种分隔符都拦），见 F-15。
5. **错误文案要说人话**：限流要说明「已临时锁定」并给 `retryAfterSec`，不要让用户以为是口令记错（F-12）。

---

## 禁止

- 返回 `{ ok: false }` 却不带 `code`。
- 同一语义自造多个 code（先查上表）。
- 在 `msg` 里拼内部异常原文（堆栈、绝对路径、证书内容）。
- 先执行副作用再校验参数。
- 静默 `catch {}` 吞掉错误而不记录（见 `logging-guidelines.md`）。
