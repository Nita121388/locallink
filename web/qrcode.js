/**
 * 纯本地 QR Code 生成器（零依赖、零外网）——设计 09 §9.4「二维码等组件纯本地 JS/SVG 生成」
 *
 * 支持：Byte 模式、纠错级别 M、版本 1–10（最长 ~216 字节），自动选版、自动选掩码（惩罚分最低）。
 * 输出：二维 boolean 矩阵 + SVG 字符串（Notion 风格圆角模块）。
 *
 * 实现规范：ISO/IEC 18004（finder/timing/alignment/暗模块/format+version 信息、
 * zigzag 数据摆放、GF(256) Reed-Solomon、8 种掩码惩罚评估）。
 */

// ---------------------------------------------------------------- GF(256)

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d; // 本原多项式 x^8+x^4+x^3+x^2+1
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

const gmul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

/** 生成 RS 纠错码字（教科书式多项式除法） */
function rsEncode(data, ecLen) {
  // gen = ∏(x - a^i)，高次在前
  let gen = [1];
  for (let i = 0; i < ecLen; i++) {
    const ng = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) {
      ng[j] ^= gen[j];
      ng[j + 1] ^= gmul(gen[j], EXP[i]);
    }
    gen = ng;
  }
  const res = new Array(ecLen).fill(0);
  for (const byte of data) {
    const factor = byte ^ res[0];
    res.shift();
    res.push(0);
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) res[j] ^= gmul(gen[j + 1], factor);
    }
  }
  return res;
}

// ---------------------------------------------------------------- 版本表（级别 M，v1–v10）

// [totalCodewords, [ [blockDataLen...], ecPerBlock ]]
const VERSION_M = {
  1: [26, [[16]], 10],
  2: [44, [[28]], 16],
  3: [70, [[44]], 26],
  4: [100, [[32, 32]], 18],
  5: [134, [[43, 43]], 24],
  6: [172, [[27, 27, 27, 27]], 16],
  7: [196, [[31, 31, 31, 31]], 18],
  8: [242, [[38, 38, 39, 39]], 22],
  9: [292, [[36, 36, 36, 37, 37]], 22],
  10: [346, [[43, 43, 43, 43, 44]], 26],
};

const ALIGNMENT = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

const sizeOf = (version) => 17 + 4 * version;

function dataCapacityBytes(version) {
  const [, blocks] = VERSION_M[version];
  const dataCodewords = blocks[0].reduce((a, b) => a + b, 0);
  // Byte 模式：4 位模式 + 计数位（v1–9 为 8 位，v10+ 为 16 位）
  const countBits = version >= 10 ? 16 : 8;
  return Math.floor((dataCodewords * 8 - 4 - countBits) / 8);
}

function pickVersion(byteLen) {
  for (let v = 1; v <= 10; v++) {
    if (byteLen <= dataCapacityBytes(v)) return v;
  }
  throw new Error(`内容过长（${byteLen} 字节 > v10-M 容量），无法生成二维码`);
}

// ---------------------------------------------------------------- 位流

class BitBuffer {
  constructor() {
    this.bits = [];
  }
  put(value, length) {
    for (let i = length - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
  }
  get length() {
    return this.bits.length;
  }
  toBytes() {
    const bytes = [];
    for (let i = 0; i < this.bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | (this.bits[i + j] || 0);
      bytes.push(b);
    }
    return bytes;
  }
}

function buildCodewords(bytes, version) {
  const [total, blocks, ecLen] = VERSION_M[version];
  const dataCodewords = total - ecLen * blocks.length;
  const buf = new BitBuffer();
  buf.put(0b0100, 4); // Byte 模式
  buf.put(bytes.length, version >= 10 ? 16 : 8); // 字符计数（v10+ 为 16 位）
  for (const b of bytes) buf.put(b, 8);
  // 终止符（最多 4 位）
  const capacityBits = dataCodewords * 8;
  const term = Math.min(4, capacityBits - buf.length);
  if (term > 0) buf.put(0, term);
  while (buf.length % 8 !== 0) buf.put(0, 1);
  // 转字节
  let data = buf.toBytes();
  // 填充字节 0xEC 0x11
  const pads = [0xec, 0x11];
  let pi = 0;
  while (data.length < dataCodewords) data.push(pads[pi++ % 2]);

  // 分块 + RS + 交错
  const dataBlocks = [];
  let off = 0;
  for (const len of blocks[0]) {
    dataBlocks.push(data.slice(off, off + len));
    off += len;
  }
  const ecBlocks = dataBlocks.map((b) => rsEncode(b, ecLen));
  const out = [];
  const maxLen = Math.max(...blocks[0]);
  for (let i = 0; i < maxLen; i++) {
    for (const b of dataBlocks) if (i < b.length) out.push(b[i]);
  }
  for (let i = 0; i < ecLen; i++) {
    for (const b of ecBlocks) out.push(b[i]);
  }
  return out;
}

// ---------------------------------------------------------------- 矩阵

function createMatrix(version) {
  const size = sizeOf(version);
  const m = Array.from({ length: size }, () => new Array(size).fill(null)); // null=保留区, true/false=模块
  return m;
}

function placeFunctionPatterns(m, version) {
  const size = m.length;
  const set = (r, c, v) => {
    if (r >= 0 && r < size && c >= 0 && c < size) m[r][c] = v;
  };
  // 三个 finder + 分隔带
  const drawFinder = (sr, sc) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inRing =
          dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        set(sr + dr, sc + dc, !!inRing);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);
  // timing
  for (let i = 8; i < size - 8; i++) {
    m[6][i] = i % 2 === 0;
    m[i][6] = i % 2 === 0;
  }
  // alignment（标准规定：只跳过三个与定位框重叠的组合，其余即使压在 timing 上也照画）
  const centers = ALIGNMENT[version] || [];
  const last = centers.length - 1;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      const cr = centers[i];
      const cc = centers[j];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const ring = Math.max(Math.abs(dr), Math.abs(dc));
          set(cr + dr, cc + dc, ring !== 1);
        }
      }
    }
  }
  // 暗模块
  m[size - 8][8] = true;
  // format 信息占位（后面写入）
  for (let i = 0; i < 9; i++) {
    if (m[8][i] === null) m[8][i] = false;
    if (m[i][8] === null) m[i][8] = false;
  }
  for (let i = 0; i < 8; i++) {
    if (m[8][size - 1 - i] === null) m[8][size - 1 - i] = false;
    if (m[size - 1 - i][8] === null) m[size - 1 - i][8] = false;
  }
  if (m[8][8] === null) m[8][8] = false;
  // version 信息占位（v ≥ 7）
  if (version >= 7) {
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 3; j++) {
        if (m[i][size - 11 + j] === null) m[i][size - 11 + j] = false;
        if (m[size - 11 + j][i] === null) m[size - 11 + j][i] = false;
      }
    }
  }
}

function isReserved(m, r, c) {
  // 函数模块在 placeFunctionPatterns 后非 null；数据摆放只写 null 格
  return m[r][c] !== null;
}

function placeData(m, codewords) {
  const size = m.length;
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  const getBit = () => {
    if (bitIndex >= totalBits) return null;
    const byte = codewords[bitIndex >> 3];
    const bit = (byte >>> (7 - (bitIndex & 7))) & 1;
    return !!bit;
  };
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1; // 跳过 timing 列
    for (let i = 0; i < size; i++) {
      const r = upward ? size - 1 - i : i;
      for (const c of [col, col - 1]) {
        if (isReserved(m, r, c)) continue;
        const bit = getBit();
        m[r][c] = bit === null ? false : bit;
        bitIndex += 1;
      }
    }
    upward = !upward;
  }
}

// 掩码函数
const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r, c) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** 生成 15 位 format 信息（含 BCH 纠错与 0x5412 掩码） */
function formatBits(maskId) {
  const ecBits = 0b00; // 级别 M
  const data = (ecBits << 3) | maskId; // 5 位
  let b = data << 10;
  const G = 0b10100110111;
  for (let i = 14; i >= 10; i--) {
    if ((b >> i) & 1) b ^= G << (i - 10);
  }
  let bits = ((data << 10) | b) ^ 0b101010000010010;
  return bits & 0x7fff;
}

/** 18 位 version 信息（v ≥ 7） */
function versionBits(version) {
  let b = version << 12;
  const G = 0b1111100100101;
  for (let i = 17; i >= 12; i--) {
    if ((b >> i) & 1) b ^= G << (i - 12);
  }
  return (version << 12) | (b & 0xfff);
}

function placeFormat(m, maskId) {
  const size = m.length;
  const bits = formatBits(maskId);
  const bit = (i) => (bits >> i) & 1;
  // 第一份：左上角
  for (let i = 0; i <= 5; i++) m[8][i] = !!bit(i);
  m[8][7] = !!bit(6);
  m[8][8] = !!bit(7);
  m[7][8] = !!bit(8);
  for (let i = 9; i <= 14; i++) m[14 - i][8] = !!bit(i); // 行 5..0
  // 第二份：右上 + 左下
  for (let i = 0; i <= 7; i++) m[8][size - 1 - i] = !!bit(i);
  for (let i = 8; i <= 14; i++) m[size - 15 + i][8] = !!bit(i);
}

function placeVersion(m, version) {
  if (version < 7) return;
  const size = m.length;
  const bits = versionBits(version);
  for (let i = 0; i < 18; i++) {
    const r = Math.floor(i / 3);
    const c = i % 3;
    const v = !!((bits >> i) & 1);
    m[r][size - 11 + c] = v;
    m[size - 11 + c][r] = v;
  }
}

function applyMask(m, maskId) {
  const size = m.length;
  const fn = MASKS[maskId];
  // 仅对数据区（非函数模块）应用掩码：重新摆放一份数据副本做对照是复杂路径，
  // 这里采用标准做法：placeData 前先标记保留区，掩码只作用于本函数可见的数据模块。
  // 因此 placeData/mask/函数模块需协同：见 encodeQR 内的实现说明。
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (m[r][c] === null) continue; // 不应出现
      if (m.__dataMask && !m.__dataMask[r][c]) continue;
      if (fn(r, c)) m[r][c] = !m[r][c];
    }
  }
}

function penalty(m) {
  const size = m.length;
  let score = 0;
  const val = (r, c) => (r >= 0 && r < size && c >= 0 && c < size ? (m[r][c] ? 1 : 0) : -1);
  // 规则 1：行/列连续同色 ≥5
  for (let r = 0; r < size; r++) {
    let run = 1;
    for (let c = 1; c < size; c++) {
      if (m[r][c] === m[r][c - 1]) run++;
      else {
        if (run >= 5) score += run - 2;
        run = 1;
      }
    }
    if (run >= 5) score += run - 2;
  }
  for (let c = 0; c < size; c++) {
    let run = 1;
    for (let r = 1; r < size; r++) {
      if (m[r][c] === m[r - 1][c]) run++;
      else {
        if (run >= 5) score += run - 2;
        run = 1;
      }
    }
    if (run >= 5) score += run - 2;
  }
  // 规则 2：2×2 同色块
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      if (m[r][c] === m[r][c + 1] && m[r][c] === m[r + 1][c] && m[r][c] === m[r + 1][c + 1]) score += 3;
    }
  }
  // 规则 3：类似 finder 的 1011101 + 4 空白
  const pat1 = [true, false, true, true, true, false, true];
  const checkPat = (get) => {
    for (let i = 0; i < 7; i++) if (get(i) !== pat1[i]) return false;
    return true;
  };
  const checkQuiet = (get) => {
    for (let i = -4; i <= 7; i++) {
      if (i >= 0 && i < 7) continue;
      if (get(i) !== false) return false;
    }
    return true;
  };
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (c + 6 < size && checkPat((i) => m[r][c + i])) score += 40;
      if (r + 6 < size && checkPat((i) => m[r + i][c])) score += 40;
      if (c + 10 < size && checkQuiet((i) => (c + i >= 0 && c + i < size ? m[r][c + i] : false))) score += 0; // 简化：不算前后空白
      if (r + 10 < size && checkQuiet((i) => (r + i >= 0 && r + i < size ? m[r + i][c] : false))) score += 0;
    }
  }
  // 规则 4：明暗比例
  let dark = 0;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (m[r][c]) dark++;
  const ratio = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(ratio - 50) / 5) * 10;
  return score;
}

/**
 * 主入口：文本 → 二维 boolean 矩阵（自动选版本与掩码，纠错级别 M）
 */
export function encodeQR(text) {
  const bytes = Array.from(new TextEncoder().encode(String(text)));
  const version = pickVersion(bytes.length);
  const size = sizeOf(version);
  const codewords = buildCodewords(bytes, version);

  let best = null;
  let bestScore = Infinity;
  let bestMask = 0;
  for (let maskId = 0; maskId < 8; maskId++) {
    const m = createMatrix(version);
    placeFunctionPatterns(m, version);
    // 记录数据区位置（掩码只作用于数据模块）
    const dataMask = Array.from({ length: size }, () => new Array(size).fill(false));
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) dataMask[r][c] = m[r][c] === null;
    m.__dataMask = dataMask;
    placeData(m, codewords);
    applyMask(m, maskId);
    placeFormat(m, maskId);
    placeVersion(m, version);
    const score = penalty(m);
    if (score < bestScore) {
      bestScore = score;
      best = m;
      bestMask = maskId;
    }
  }
  // 去掉内部字段，返回纯矩阵
  const out = best.map((row) => row.slice());
  out.size = size;
  out.version = version;
  out.mask = bestMask;
  return out;
}

/**
 * 矩阵 → Notion 风格 SVG（圆角模块 + 三圆角定位角 + 中心留白图标位）
 */
export function qrToSvg(matrix, { scale = 6, margin = 4, quietIcon = false, dark = '#1f1f1f' } = {}) {
  const size = matrix.length;
  const dim = (size + margin * 2) * scale;
  const rects = [];
  // 定位框区域（三个 8×8）画整块
  const inFinderZone = (r, c) =>
    (r < 8 && c < 8) || (r < 8 && c >= size - 8) || (r >= size - 8 && c < 8);
  // 数据模块
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!matrix[r][c]) continue;
      if (inFinderZone(r, c)) continue;
      if (quietIcon && r >= (size >> 1) - 2 && r <= (size >> 1) + 2 && c >= (size >> 1) - 2 && c <= (size >> 1) + 2) continue;
      const x = (c + margin) * scale;
      const y = (r + margin) * scale;
      rects.push(`<rect x="${x}" y="${y}" width="${scale - 0.6}" height="${scale - 0.6}" rx="${Math.max(1, scale * 0.28)}" fill="${dark}"/>`);
    }
  }
  // 三个定位角
  const drawFinder = (fr, fc) => {
    const x = (fc + margin) * scale;
    const y = (fr + margin) * scale;
    const w8 = 7 * scale;
    const w5 = 5 * scale;
    const w3 = 3 * scale;
    const off1 = scale;
    const off2 = 2 * scale;
    return (
      `<rect x="${x}" y="${y}" width="${w8}" height="${w8}" rx="${scale * 1.4}" fill="${dark}"/>` +
      `<rect x="${x + off1}" y="${y + off1}" width="${w5}" height="${w5}" rx="${scale}" fill="#ffffff"/>` +
      `<rect x="${x + off2}" y="${y + off2}" width="${w3}" height="${w3}" rx="${scale * 0.7}" fill="${dark}"/>`
    );
  };
  const finders = drawFinder(0, 0) + drawFinder(0, size - 7) + drawFinder(size - 7, 0);
  const icon = quietIcon
    ? `<rect x="${(dim - 44) / 2}" y="${(dim - 44) / 2}" width="44" height="44" rx="12" fill="#ffffff" stroke="#ebebea" stroke-width="2"/><text x="${dim / 2}" y="${dim / 2 + 8}" text-anchor="middle" font-size="24">📱</text>`
    : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" viewBox="0 0 ${dim} ${dim}" role="img" aria-label="扫码接入二维码">` +
    `<rect width="${dim}" height="${dim}" fill="#ffffff"/>${rects.join('')}${finders}${icon}</svg>`
  );
}

export function qrSvgFor(text, opts) {
  return qrToSvg(encodeQR(text), opts);
}
