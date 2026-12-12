/**
 * 设备小程序（device apps）：扫描目录、解析 manifest、校验参数、生成执行环境变量。
 *
 * 设计：.trellis/tasks/12-12-device-apps/design.md
 * 约束：
 *   - 脚本正文不出设备，本模块只在设备侧使用；
 *   - 参数走环境变量注入（LL_APP_<ID>），绝不拼接命令行；
 *   - 所有解析/校验函数为纯函数，便于单测。
 */

import fs from 'node:fs';
import path from 'node:path';

export const APP_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const PARAM_ID_RE = /^[a-z][a-z0-9_]{0,31}$/;
export const PARAM_TYPES = new Set(['string', 'choice', 'secret']);
export const MAX_PARAMS = 32;
export const MAX_VALUE_LEN = 4096;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const DEFAULT_TIMEOUT_SEC = 300;
export const MAX_TIMEOUT_SEC = 3600;
export const MANIFEST_FILE = 'manifest.json';
const RUN_CANDIDATES = ['run.ps1', 'run.bat', 'run.sh'];

const asString = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');

function invalid(reason) {
  return { ok: false, reason };
}

/**
 * 校验参数声明数组。非法项被丢弃并记录原因，不影响其余参数（避免改一个字段全废）。
 * @returns {{ params: object[], problems: string[] }}
 */
export function validateParams(rawParams) {
  const params = [];
  const problems = [];
  if (rawParams === undefined || rawParams === null) return { params, problems };
  if (!Array.isArray(rawParams)) {
    problems.push('params 必须是数组');
    return { params, problems };
  }
  if (rawParams.length > MAX_PARAMS) {
    problems.push(`参数数量 ${rawParams.length} 超过上限 ${MAX_PARAMS}，多余项已忽略`);
  }
  const seen = new Set();
  rawParams.slice(0, MAX_PARAMS).forEach((raw, i) => {
    const at = `params[${i}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      problems.push(`${at} 必须是对象`);
      return;
    }
    const id = String(raw.id ?? '').trim();
    if (!PARAM_ID_RE.test(id)) {
      problems.push(`${at}.id 非法: ${JSON.stringify(raw.id)}`);
      return;
    }
    if (seen.has(id)) {
      problems.push(`${at}.id 重复: ${id}`);
      return;
    }
    const type = String(raw.type ?? 'string').trim().toLowerCase();
    if (!PARAM_TYPES.has(type)) {
      problems.push(`${at}.type 非法: ${raw.type}（可选 string / choice / secret）`);
      return;
    }
    const item = {
      id,
      label: asString(raw.label, 80) || id,
      type,
      required: raw.required === true,
    };
    if (type === 'choice') {
      const options = Array.isArray(raw.options)
        ? raw.options.filter((o) => typeof o === 'string' || typeof o === 'number').map((o) => String(o).slice(0, 200))
        : [];
      if (!options.length) {
        problems.push(`${at}.options 为空（choice 类型必须给选项）`);
        return;
      }
      item.options = options.slice(0, 50);
    }
    if (raw.default !== undefined && raw.default !== null) {
      const def = String(raw.default);
      if (def.length > MAX_VALUE_LEN) {
        problems.push(`${at}.default 超过 ${MAX_VALUE_LEN} 字符`);
      } else if (type === 'choice' && !item.options.includes(def)) {
        problems.push(`${at}.default 不在 options 内: ${def}`);
      } else {
        item.default = def;
      }
    }
    if (typeof raw.placeholder === 'string' && raw.placeholder) item.placeholder = raw.placeholder.slice(0, 120);
    if (typeof raw.hint === 'string' && raw.hint) item.hint = raw.hint.slice(0, 200);
    if (raw.showIf && typeof raw.showIf === 'object') {
      const depId = String(raw.showIf.id ?? '').trim();
      const equals = raw.showIf.equals;
      if (PARAM_ID_RE.test(depId) && equals !== undefined && equals !== null) {
        item.showIf = { id: depId, equals: String(equals).slice(0, 200) };
      } else {
        problems.push(`${at}.showIf 非法，已忽略`);
      }
    }
    seen.add(id);
    params.push(item);
  });
  return { params, problems };
}

/**
 * 在目录里找出要执行的脚本。runField 为空时按 run.ps1 / run.bat / run.sh 依次查找。
 * @param {string[]} files 目录内文件名列表（由调用方提供，便于测试）
 */
export function pickRunScript(dirPath, runField, files) {
  const available = new Set(files || []);
  if (runField) {
    const name = String(runField).trim();
    if (!name || name.includes('..') || name.includes('/') || name.includes('\\')) return null;
    if (!available.has(name)) return null;
    return path.join(dirPath, name);
  }
  for (const candidate of RUN_CANDIDATES) {
    if (available.has(candidate)) return path.join(dirPath, candidate);
  }
  return null;
}

/**
 * 解析 manifest.json 文本。
 * @param {string} dirName 所在目录名（appId 缺省值，且必须与显式 id 一致）
 * @param {string} rawText manifest 文本
 * @returns {{ok: true, app: object} | {ok: false, reason: string}}
 */
export function parseManifest(dirName, rawText) {
  // Windows 记事本 / VS Code / PowerShell 都可能写 UTF-8 BOM，JSON.parse 不认，先剥掉
  if (typeof rawText === 'string') rawText = rawText.replace(/^\uFEFF/, '');
  if (typeof rawText !== 'string' || !rawText.trim()) return invalid('manifest.json 为空');
  if (Buffer.byteLength(rawText, 'utf8') > MAX_MANIFEST_BYTES) {
    return invalid(`manifest.json 超过 ${MAX_MANIFEST_BYTES} 字节`);
  }
  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    return invalid(`manifest.json 解析失败: ${err.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid('manifest.json 必须是对象');

  const id = String(raw.id ?? dirName).trim();
  if (!APP_ID_RE.test(id)) {
    const fromDir = raw.id === undefined;
    return invalid(
      fromDir
        ? `目录名不能作为 id（只能小写字母或数字开头，其后允许小写字母、数字、点、下划线、连字符）: ${dirName}`
        : `id 非法（只能小写字母或数字开头，其后允许小写字母、数字、点、下划线、连字符）: ${JSON.stringify(raw.id)}`
    );
  }
  if (id !== dirName) return invalid(`id 与目录名不一致: ${id} != ${dirName}`);

  const name = asString(raw.name, 60).trim();
  if (!name) return invalid('name 必填');

  const { params, problems } = validateParams(raw.params);

  let timeoutSec = Number(raw.timeoutSec);
  if (!Number.isFinite(timeoutSec)) timeoutSec = DEFAULT_TIMEOUT_SEC;
  timeoutSec = Math.min(Math.max(Math.round(timeoutSec), 1), MAX_TIMEOUT_SEC);

  const app = {
    id,
    name,
    description: asString(raw.description, 300),
    icon: asString(raw.icon, 8),
    timeoutSec,
    confirm: raw.confirm === true,
    params,
  };
  if (typeof raw.run === 'string' && raw.run.trim()) app.run = raw.run.trim().slice(0, 80);
  const out = { ok: true, app };
  if (problems.length) out.problems = problems;
  return out;
}

/**
 * 扫描 apps 根目录。不存在则视为空（不是错误）。
 * @returns {{apps: object[], invalid: {dir: string, reason: string}[]}}
 */
export function scanApps(rootDir) {
  const apps = [];
  const invalidList = [];
  if (!rootDir) return { apps, invalid: invalidList };
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return { apps, invalid: invalidList };
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirName = entry.name;
    if (dirName.startsWith('.') || dirName.startsWith('_')) continue;
    const dirPath = path.join(rootDir, dirName);
    let files;
    try {
      files = fs.readdirSync(dirPath);
    } catch {
      continue;
    }
    if (!files.includes(MANIFEST_FILE)) continue;
    let rawText;
    try {
      rawText = fs.readFileSync(path.join(dirPath, MANIFEST_FILE), 'utf8');
    } catch (err) {
      invalidList.push({ dir: dirName, reason: `manifest.json 读取失败: ${err.message}` });
      continue;
    }
    const parsed = parseManifest(dirName, rawText);
    if (!parsed.ok) {
      invalidList.push({ dir: dirName, reason: parsed.reason });
      continue;
    }
    const runPath = pickRunScript(dirPath, parsed.app.run, files);
    if (!runPath) {
      invalidList.push({ dir: dirName, reason: `缺少启动脚本（run.ps1 / run.bat / run.sh${parsed.app.run ? `，或 manifest 指定的 ${parsed.app.run}` : ''}）` });
      continue;
    }
    apps.push({ ...parsed.app, runPath, dirPath });
  }
  apps.sort((a, b) => a.id.localeCompare(b.id));
  return { apps, invalid: invalidList };
}

/** 对外暴露的清单形态：不带 run 与本地路径（脚本文件名属于设备内部实现）。 */
export function toPublicApp(app) {
  const out = {
    id: app.id,
    name: app.name,
    description: app.description || '',
    icon: app.icon || '',
    timeoutSec: app.timeoutSec,
    confirm: !!app.confirm,
    params: app.params || [],
  };
  return out;
}

/**
 * 校验一次运行的入参并生成环境变量。
 * @returns {{ok:true, env:object, echo:object} | {ok:false, code:string, msg:string}}
 */
export function prepareRun(app, inputParams) {
  const input = inputParams && typeof inputParams === 'object' && !Array.isArray(inputParams) ? inputParams : {};
  const env = {
    LL_APP_ID: String(app.id),
    LL_APP_NAME: String(app.name || ''),
  };
  const echo = {};
  for (const p of app.params || []) {
    const raw = input[p.id];
    const has = raw !== undefined && raw !== null && String(raw) !== '';
    if (!has) {
      if (p.required) return { ok: false, code: 'E_BAD_REQ', msg: `缺少必填参数: ${p.label || p.id}` };
      continue;
    }
    const value = String(raw);
    if (value.length > MAX_VALUE_LEN) {
      return { ok: false, code: 'E_BAD_REQ', msg: `参数 ${p.label || p.id} 超过 ${MAX_VALUE_LEN} 字符` };
    }
    if (p.type === 'choice' && !(p.options || []).includes(value)) {
      return { ok: false, code: 'E_BAD_REQ', msg: `参数 ${p.label || p.id} 不在可选范围内` };
    }
    env[`LL_APP_${p.id.toUpperCase()}`] = value;
    echo[p.id] = p.type === 'secret' ? '***' : value;
  }
  return { ok: true, env, echo };
}
