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
  // 算法/大模型风味（2026-12-09 补充）：形容词还是形容词，只是带点工程味
  '收敛了的', '过拟合的', '正则化的', '稀疏的', '并行的', '递归的', '迭代中的',
  '可微的', '带梯度的', '剪枝后的', '量化的', '蒸馏过的', '高阶的', '正交的',
  '凸的', '半精度的', '退了火的', '低秩的', '端到端的', '自适应的', '补齐的',
];

const NOUNS = [
  '水獭', '考拉', '树懒', '章鱼', '刺猬', '水母', '松鼠', '企鹅', '小熊猫', '海豹',
  '猫头鹰', '柴犬', '向日葵', '豌豆', '蘑菇', '仙人掌', '蒲公英', '含羞草', '草莓',
  '蓝莓', '柠檬', '咖啡豆', '吐司', '布丁', '麻薯', '饭团', '海豚', '鲸鱼', '萤火虫',
  '西瓜', '南瓜', '栗子', '核桃', '青柠', '棉花糖', '小汤圆', '格子', '齿轮', '电池',
  // 算法（数值/优化/图/数据结构）
  '三次样条', '快速傅里叶', '蒙特卡洛', '动态规划', '梯度下降', '反向传播', '卡尔曼滤波',
  '最小二乘', '贝叶斯', '奇异值分解', '小波变换', '马尔可夫链', '拓扑排序', '二分查找',
  '红黑树', '二叉堆', '并查集', '哈希表', '决策树', '支持向量机', '卷积核', '残差连接',
  '拉格朗日', '牛顿法', '模拟退火', '遗传算法', '贪心算法', '流式归约', '布隆过滤',
  // 大模型 / 训练推理
  '注意力机制', '位置编码', '温度参数', '思维链', '知识蒸馏', '量化权重', '词向量',
  '梯度消失', '多头注意力', '专家混合', '上下文窗口', '提示词', '微调', '对齐',
  '剪枝', '嵌入向量', '奖励模型', '采样器', '推理栈', '批归一化',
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

/**
 * 精选单码位 Emoji 池（设计 08 §4）：跨 Windows/macOS 渲染清晰的高频 Emoji。
 * 只收单码位（U+1F300+ 区间常见字符），避免多码字序列（VS16/ZWJ）在旧系统掉图。
 */
const AVATAR_EMOJIS = [
  // 动物
  '🦊', '🐱', '🐶', '🐼', '🐨', '🦁', '🐯', '🐸', '🐙', '🦋', '🐢', '🦉',
  '🦭', '🦔', '🐧', '🦄', '🐝', '🐬', '🐳', '🦈', '🦩', '🦖', '🦕', '🦡',
  // 植物与自然
  '🌵', '🌻', '🍄', '🌙', '⚡', '🔥', '🌈', '❄', '🌊', '🌱', '🍀', '🌸',
  '🌵', '🌴', '🌲', '🍁', '🪴',
  // 食物
  '☕', '🍵', '🍉', '🍑', '🥑', '🥐', '🍇', '🍓', '🍋', '🍈', '🍬', '🍪',
  '🍩', '🍙', '🍡', '🧁', '🥝', '🥜',
  // 日常物件与符号
  '🚀', '🎯', '🧩', '🎧', '📷', '🧭', '💡', '🔧', '🧲', '🔭', '🪀', '🎨',
  '🎸', '☄', '🪁', '🧊', '🔮', '👑',
]
  // 去重（防止手滑重复）并固定顺序
  .filter((e, i, arr) => arr.indexOf(e) === i);

// 12 组柔和浅底色（CSS background 值，头像渐变底）
const AVATAR_BACKGROUNDS = [
  'linear-gradient(135deg,#93c5fd,#3b82f6)',
  'linear-gradient(135deg,#86efac,#16a34a)',
  'linear-gradient(135deg,#fcd34d,#f59e0b)',
  'linear-gradient(135deg,#fca5a5,#ef4444)',
  'linear-gradient(135deg,#c4b5fd,#7c3aed)',
  'linear-gradient(135deg,#a5f3fc,#0891b2)',
  'linear-gradient(135deg,#fbcfe8,#ec4899)',
  'linear-gradient(135deg,#fde68a,#d97706)',
  'linear-gradient(135deg,#bbf7d0,#22c55e)',
  'linear-gradient(135deg,#a5b4fc,#6366f1)',
  'linear-gradient(135deg,#fecaca,#dc2626)',
  'linear-gradient(135deg,#99f6e4,#0d9488)',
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

/** 随机生成一个头像（设计 08 §4）：真随机 emoji + 底色，尽量避开 current 的 emoji */
export function randomAvatar(current = null) {
  let emoji = AVATAR_EMOJIS[crypto.randomInt(AVATAR_EMOJIS.length)];
  if (AVATAR_EMOJIS.length > 1 && current) {
    const curEmoji = String((current && current.emoji) || current || '').trim();
    if (curEmoji) {
      for (let i = 0; i < 8 && emoji === curEmoji; i++) {
        emoji = AVATAR_EMOJIS[crypto.randomInt(AVATAR_EMOJIS.length)];
      }
    }
  }
  const bg = AVATAR_BACKGROUNDS[crypto.randomInt(AVATAR_BACKGROUNDS.length)];
  return { emoji, bg };
}

/** 校验自定义 emoji：单码位、长度合理（防注入与多码字序列） */
export function sanitizeAvatarEmoji(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  // 去 VS16 / ZWJ / 键帽等组合字符后必须仍是单字符
  const bare = s.replace(/[\uFE0E\uFE0F\u200D]/g, '');
  if (bare.length !== s.length) return null; // 含组合控制符，拒绝
  if ([...s].length !== 1) return null; // 必须单码位
  if (!/^\p{Extended_Pictographic}$/u.test(s)) return null; // 必须是 Emoji
  return s;
}

export const AVATAR_POOL = { AVATAR_EMOJIS, AVATAR_BACKGROUNDS };
