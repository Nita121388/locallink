# Quality Guidelines（后端）

> 零构建、零框架、可跨平台、每改必测。

---

## 语言与运行时

- 纯 **ESM**（`import`/`export`，无 `require`、无 `__dirname` 直接用 → 用 `fileURLToPath(import.meta.url)`）。
- **Node >= 22**，可用 `node:crypto`、`fetch`、顶层 `await`、`structuredClone`。
- 不用 TypeScript、不用打包器、不引入 lint 框架（ESLint/Prettier 都没有）。风格靠约定 + `node --check`。
- 新增依赖需要强理由：目前全库只有 `express` + `ws`。能在 30 行内手写的不加包。

---

## 必须通过的门禁（CI 会跑）

1. **语法**：所有 `server/src/*.js`、`server/scripts/*.js`、`agent-node/src/*.js`、`web/*.js`、`web/components/*.js`、`skills/locallink/scripts/*.{mjs,js}`、`tests/*.mjs` 逐个 `node --check`。

   > **已知漏检（2026-12-12 实测）**：`web/*.js`、`web/components/*.js` 没有就近 `package.json` 的 `"type": "module"`，`node --check` 把它们当 ESM 后**直接返回 0，不校验语法**（Node v22.18.0：故意写坏的 `export const a = ;` 也 exit 0）。这些文件必须额外用 `node --input-type=module --check < <file>` 再验一遍，详见 [`ca-trust-deployment.md`](./ca-trust-deployment.md) §8.3。新 UI 另需配套 `tests/*-ui-check.mjs`（真服务端 + headless Chrome），否则“语法通过”等于什么都没验。
2. **硬约束扫描**（`ci.yml` lint job）：
   - 真实代码（非注释）中出现 `-EncodedCommand` 直接失败——会被杀软判为恶意。
   - `.cmd` 文件必须纯 ASCII。
3. **Windows 端到端**：`e2e-windows` job 编译 C# agent 并跑端到端套件。

本地等价：

```bash
for f in server/src/*.js agent-node/src/*.js web/*.js web/components/*.js tests/*.mjs; do node --check "$f"; done
# web/*.js 必须再跑一遍 ESM 模式（node --check 对 ESM 文件是空转）
for f in web/*.js web/components/*.js; do node --input-type=module --check < "$f"; done
```

---

## 测试约定（`tests/*.mjs`）

- 命名：`<domain>-test.mjs` / `<feature>-check.mjs`；一个文件一个契约面。
- 形态：**独立进程可跑**，`node tests/xxx.mjs`，退出码 0=全绿，非 0=失败；文件末尾打印 `结果：N 通过 / M 失败`。
- 不用测试框架，自建计数器：

```js
let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('  [OK] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (detail ? ' -- ' + detail : '')); }
};
```

- **自起服务**：`createServerApp(config)` + `listen(0, '127.0.0.1')` 拿随机端口，绝不占用固定端口。
- **自建临时目录**：`tmp/<test-name>/`，开头 `fs.rmSync(root, { recursive: true, force: true })`，不污染真实 `data/`。
- **可跨平台**：涉及路径/进程/信号时加平台守卫（`process.platform`），Windows 上不能跑的能力显式 skip 并说明原因（F-09 教训：4 个套件曾因绝对路径/信号断言在 macOS 失败）。
- 断言用 `node:assert/strict`。
- **测试驱动修改**：修复 bug 前先写能复现的用例（如 `audit/2026-12-10/run/repro-epipe-spin.mjs`）。

### 子进程/外部命令

- 用 `execFile`（不经过 shell），参数数组传，不拼字符串。
- 设置超时；结束时确保 kill，避免孤儿进程。

---

## 代码风格（实际约定）

- 2 空格缩进，单引号，行尾分号，`const` 优先。
- 文件名小驼峰（`messageStore.js`、`transferManager.js`）；导出用 `export class X` / `export function x`。
- 注释写**为什么**（决策、坑、历史原因），不写「这里是赋值」。
- 中英混排：代码标识符英文，注释与用户可见文案中文。
- 私有成员前缀 `_`（`_append`、`_dirtyCount`）。
- 常量全大写置顶（`MAX_IN_MEMORY`、`LOAD_TAIL_LINES`）。
- 早返回，禁止深层嵌套（>3 层就抽函数）。

---

## 安全约束（硬性）

1. 所有路由必须有显式鉴权（`auth.middleware` / `ownerGuard`），公开路由要在注释里说明原因。
2. 设备身份 = 设备指纹 + mTLS/令牌，不用「用户名密码」模型；权限域只有 `read / transfer / exec / admin`。
3. 审批类操作**永远留给人**：CLI/AI 凭证不得含 `admin`。
4. 比较敏感值用 `crypto.timingSafeEqual`（见 `auth.js` 的 `timingSafeEqualHex`）。
5. 路径类输入必须过校验/白名单（服务端 `E_BAD_REQ`，agent 侧 `pathGuard.js`）。
6. 限流/锁定要有，且错误文案不能误导（见 `error-handling.md`）。

---

## 禁止模式

| 禁止 | 原因 |
|---|---|
| 引入数据库/ORM/迁移工具 | 见 `database-guidelines.md` |
| `require()` / `__dirname` | ESM |
| 在模块里硬编码 `./data` 路径 | 必须走 config |
| 静默 `catch {}` 不记日志 | 排障黑洞（F-01 类问题难定位） |
| 静默截断超长用户输入 | D-04 拍板：直接拒 |
| 在 `server.js` 堆大段业务逻辑 | 见 `directory-structure.md` |
| `-EncodedCommand`、`.cmd` 非 ASCII | CI 失败 + 杀软误杀 |
| 固定端口/固定 tmp 路径写测试 | 并发冲突、污染仓库 |
| 把密钥/令牌/口令写日志或 JSONL | 安全红线 |
