import crypto from 'node:crypto';

/**
 * 设备随机名生成（LocalSend / 植物大战僵尸 风格：形容词 + 名词）
 *
 * - 确定性：同一个 seed（deviceId）永远得到同一个名字，刷新/重启不变；
 * - 可重掷：传 random:true 或不同 seed 即换一个；
 * - 纯中文、无商标词，适合内网自用。
 */

const ADJECTIVES = [
  '闪亮的', '害羞的', '打盹的', '元气满满的', '严谨的', '慢吞吞的', '爱笑的', '好奇的',
  '毛茸茸的', '戴眼镜的', '会魔法的', '跑得快的', '爱吃萝卜的', '夜猫子', '一丝不苟的',
  '迷迷糊糊的', '闪闪发光的', '安静的', '暴躁的', '温柔的', '勤快的', '神神秘秘的',
  '大力气的', '轻飘飘的', '爱喝咖啡的', '戴帽子的', '会唱歌的', '爱发呆的', '气鼓鼓的',
  '转圈圈的', '爱干净的', '打呼噜的', '会写字的', '爱晒太阳的',
];

const NOUNS = [
  '水獭', '考拉', '树懒', '章鱼', '刺猬', '水母', '松鼠', '企鹅', '小熊猫', '海豹',
  '猫头鹰', '柴犬', '向日葵', '豌豆', '蘑菇', '仙人掌', '蒲公英', '含羞草', '草莓',
  '蓝莓', '柠檬', '咖啡豆', '吐司', '布丁', '麻薯', '饭团', '海豚', '鲸鱼', '萤火虫',
  '西瓜', '南瓜', '栗子', '核桃', '青柠', '棉花糖', '小汤圆', '格子', '齿轮', '电池',
];

function pickIndexes(seed) {
  const hash = crypto.createHash('sha256').update(String(seed)).digest();
  const a = hash.readUInt32BE(0) % ADJECTIVES.length;
  const n = hash.readUInt32BE(4) % NOUNS.length;
  return { a, n };
}

/** 由 seed 确定性生成（同一设备永远同名） */
export function nameFromSeed(seed) {
  const { a, n } = pickIndexes(seed);
  return `${ADJECTIVES[a]}${NOUNS[n]}`;
}

/** 随机生成（重掷用） */
export function randomName() {
  const a = crypto.randomInt(ADJECTIVES.length);
  const n = crypto.randomInt(NOUNS.length);
  return `${ADJECTIVES[a]}${NOUNS[n]}`;
}

/** 判断一个 label 是否像机器名（DESKTOP-XXXX / LAB-PC-01 / 纯 UUID），用于建议改名 */
export function looksLikeHostname(label) {
  const s = String(label || '').trim();
  if (!s) return true;
  if (/^DESKTOP-[A-Z0-9]+$/i.test(s)) return true;
  if (/^[A-Z0-9]+-[A-Z0-9]+$/i.test(s) && s === s.toUpperCase()) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s)) return true;
  if (/^Lab-PC-\d+$/i.test(s)) return true;
  return false;
}

export const NAME_WORDLISTS = { ADJECTIVES, NOUNS };

// ---------------------------------------------------------------- 头像（emoji + 渐变底色）

const AVATAR_EMOJIS = [
  '🦦', '🐨', '🦥', '🐙', '🦔', '🪼', '🐿️', '🐧', '🐼', '🦭', '🦉', '🐕',
  '🌻', '🫛', '🍄', '🌵', '🌾', '🌱', '🍓', '🫐', '🍋', '☕', '🍞', '🍮',
  '🍡', '🍙', '🐬', '🐳', '🪰', '🍉', '🎃', '🌰', '🥜', '🍈', '🧸', '🫧',
  '🦋', '🐝', '🐳', '🦩', '🐢', '🦭', '🌵', '🍇', '🍑', '🥝', '🧊', '🔮',
];

// 6 套渐变底色（CSS background 值）
const AVATAR_BACKGROUNDS = [
  'linear-gradient(135deg,#93c5fd,#3b82f6)',
  'linear-gradient(135deg,#86efac,#16a34a)',
  'linear-gradient(135deg,#fcd34d,#f59e0b)',
  'linear-gradient(135deg,#fca5a5,#ef4444)',
  'linear-gradient(135deg,#c4b5fd,#7c3aed)',
  'linear-gradient(135deg,#a5f3fc,#0891b2)',
];

/**
 * 由 id 确定性生成头像：同一个 id 永远同一个 emoji + 同一套底色。
 * seed 建议用 participant id（device:<uuid> / guest:<uuid> / user:<name>）
 */
export function avatarFor(id) {
  const hash = crypto.createHash('sha256').update(String(id)).digest();
  const e = hash.readUInt32BE(0) % AVATAR_EMOJIS.length;
  const b = hash.readUInt32BE(4) % AVATAR_BACKGROUNDS.length;
  return { emoji: AVATAR_EMOJIS[e], bg: AVATAR_BACKGROUNDS[b], bgIndex: b };
}

/** 只轮换头像（不动名字）：换一个 emoji/底色，用轮换计数做 seed */
export function rotateAvatar(id, round = Date.now()) {
  return avatarFor(`${id}#${round}`);
}
