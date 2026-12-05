/**
 * @file src/core/config/translationLoadingStyle.ts
 * 文件职责：定义网页段落翻译加载指示器的可选视觉样式、每日/每次随机模式、默认值、配置归一化与运行时解析规则。
 * 主要内容：维护 23 种具象动画预设、每日随机/每次随机动态模式与默认值；设置中的末尾“无”映射到现有动画开关，保留上次加载样式并兼容已保存配置。
 * 模块边界：本文件只描述纯配置、展示元数据与确定性/随机解析算法，不创建 DOM、不运行动画，也不读写浏览器存储。
 */

export const translationLoadingStyleOptions = [
  {
    value: 'ring',
    label: '柔和圆环',
    description: '保留熟悉的旋转反馈，颜色和尺寸更克制',
    labelKey: 'settings.advanced.translationLoadingStyle.ring.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.ring.description',
  },
  {
    value: 'minimal',
    label: '简洁',
    description: '低存在感的轻柔呼吸点，适合长时间阅读',
    labelKey: 'settings.advanced.translationLoadingStyle.minimal.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.minimal.description',
  },
  {
    value: 'dots',
    label: '跳跃圆点',
    description: '三个小点依次轻跳，节奏明快但不刺眼',
    labelKey: 'settings.advanced.translationLoadingStyle.dots.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.dots.description',
  },
  {
    value: 'orbit',
    label: '行星轨道',
    description: '小圆点沿轨道缓慢运行，带一点探索感',
    labelKey: 'settings.advanced.translationLoadingStyle.orbit.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.orbit.description',
  },
  {
    value: 'sparkle',
    label: '星光',
    description: '两颗小星交替闪烁，为等待增加一点趣味',
    labelKey: 'settings.advanced.translationLoadingStyle.sparkle.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.sparkle.description',
  },
  {
    value: 'pulse',
    label: '涟漪扩散',
    description: '柔和圆环向外扩散，像水面落下一滴雨',
    labelKey: 'settings.advanced.translationLoadingStyle.pulse.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.pulse.description',
  },
  {
    value: 'wave',
    label: '起伏波形',
    description: '三根短线依次起伏，像一段安静的声波',
    labelKey: 'settings.advanced.translationLoadingStyle.wave.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.wave.description',
  },
  {
    value: 'sweep',
    label: '光线扫过',
    description: '一束小光点横向扫过，节奏清晰而轻快',
    labelKey: 'settings.advanced.translationLoadingStyle.sweep.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.sweep.description',
  },
  {
    value: 'hourglass',
    label: '流沙沙漏',
    description: '上下两瓣交替翻转，像细沙缓缓流动',
    labelKey: 'settings.advanced.translationLoadingStyle.hourglass.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.hourglass.description',
  },
  {
    value: 'comet',
    label: '小彗星',
    description: '小彗星拖着尾巴掠过，带一点探索感',
    labelKey: 'settings.advanced.translationLoadingStyle.comet.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.comet.description',
  },
  {
    value: 'flip',
    label: '翻转方块',
    description: '小方块在原地翻面，利落地提示正在处理',
    labelKey: 'settings.advanced.translationLoadingStyle.flip.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.flip.description',
  },
  {
    value: 'bounce',
    label: '弹跳小球',
    description: '一颗小球轻轻弹起又落下，反馈直观明快',
    labelKey: 'settings.advanced.translationLoadingStyle.bounce.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.bounce.description',
  },
  {
    value: 'typing',
    label: '打字光标',
    description: '细光标规律闪烁，像译文正在逐字准备',
    labelKey: 'settings.advanced.translationLoadingStyle.typing.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.typing.description',
  },
  {
    value: 'scan',
    label: '扫描线',
    description: '细线往返扫描，呈现快速检查中的状态',
    labelKey: 'settings.advanced.translationLoadingStyle.scan.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.scan.description',
  },
  {
    value: 'signal',
    label: '信号柱',
    description: '三根信号柱按序亮起，显示翻译正在连线',
    labelKey: 'settings.advanced.translationLoadingStyle.signal.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.signal.description',
  },
  {
    value: 'star',
    label: '闪耀星星',
    description: '金色五角星伴随微光轻晃闪烁，为等待增添明快星意',
    labelKey: 'settings.advanced.translationLoadingStyle.star.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.star.description',
  },
  {
    value: 'rainbow',
    label: '彩虹桥',
    description: '四色彩虹弧线由内而外依次舒展，轻快又充满色彩',
    labelKey: 'settings.advanced.translationLoadingStyle.rainbow.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.rainbow.description',
  },
  {
    value: 'prism',
    label: '彩虹光环',
    description: '七彩光谱圆环流转旋转，中心棱光随之微闪',
    labelKey: 'settings.advanced.translationLoadingStyle.prism.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.prism.description',
  },
  {
    value: 'windmill',
    label: '彩色风车',
    description: '四片彩色风叶轻快旋转，像微风吹过的小玩具',
    labelKey: 'settings.advanced.translationLoadingStyle.windmill.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.windmill.description',
  },
  {
    value: 'sakura',
    label: '樱花旋转',
    description: '五瓣樱花携金色花蕊缓缓旋动，轻盈柔和',
    labelKey: 'settings.advanced.translationLoadingStyle.sakura.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.sakura.description',
  },
  {
    value: 'heart',
    label: '心动节拍',
    description: '玫红爱心按心跳节奏轻跃，伴随柔和光圈扩散',
    labelKey: 'settings.advanced.translationLoadingStyle.heart.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.heart.description',
  },
  {
    value: 'candy',
    label: '糖果彩豆',
    description: '三颗糖果色小圆豆依次弹跳，色彩俏皮活泼',
    labelKey: 'settings.advanced.translationLoadingStyle.candy.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.candy.description',
  },
  {
    value: 'aurora',
    label: '极光流转',
    description: '青蓝与紫罗兰极光环绕星芒旋转，梦幻静谧',
    labelKey: 'settings.advanced.translationLoadingStyle.aurora.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.aurora.description',
  },
] as const

export type ConcreteTranslationLoadingStyle = typeof translationLoadingStyleOptions[number]['value']

/** 动态随机模式写入配置，在真正渲染加载指示器时解析为 23 种具象样式之一。 */
export const translationLoadingRandomStyleOptions = [
  {
    value: 'daily-random',
    label: '每日随机',
    description: '每天自动切换一款加载样式，当天所有页面保持一致',
    labelKey: 'settings.advanced.translationLoadingStyle.dailyRandom.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.dailyRandom.description',
  },
  {
    value: 'each-random',
    label: '每次随机',
    description: '每次翻译随机展示一款加载样式，每次都有新鲜感',
    labelKey: 'settings.advanced.translationLoadingStyle.eachRandom.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.eachRandom.description',
  },
] as const

export type TranslationLoadingRandomStyle = typeof translationLoadingRandomStyleOptions[number]['value']

export type TranslationLoadingStyle = ConcreteTranslationLoadingStyle | TranslationLoadingRandomStyle

export const DEFAULT_TRANSLATION_LOADING_STYLE: ConcreteTranslationLoadingStyle = 'ring'

/** “无”是动画关闭状态的设置入口，不作为新的网页加载样式写入配置。 */
export const translationLoadingStyleChoices = [
  ...translationLoadingRandomStyleOptions,
  ...translationLoadingStyleOptions,
  {
    value: 'none',
    label: '无',
    description: '关闭界面动画，保留静态加载与结果反馈',
    labelKey: 'settings.advanced.translationLoadingStyle.none.label',
    descriptionKey: 'settings.advanced.translationLoadingStyle.none.description',
  },
] as const

export type TranslationLoadingStyleChoice = typeof translationLoadingStyleChoices[number]['value']

type AnimationSettings = {animations: boolean; translationLoadingStyle: TranslationLoadingStyle}

export function isConcreteTranslationLoadingStyle(value: unknown): value is ConcreteTranslationLoadingStyle {
  return translationLoadingStyleOptions.some(option => option.value === value)
}

export function isRandomTranslationLoadingStyle(value: unknown): value is TranslationLoadingRandomStyle {
  return translationLoadingRandomStyleOptions.some(option => option.value === value)
}

/** 旧配置关闭动画时也在选择器中显示“无”，而不是误标记上一次的动画样式。 */
export function getTranslationLoadingStyleChoice(config: AnimationSettings): TranslationLoadingStyleChoice {
  return config.animations ? config.translationLoadingStyle : 'none'
}

/** 任一动画预设或随机模式直接开启动画；关闭只修改原开关，保留用于静态反馈的样式。 */
export function applyTranslationLoadingStyleChoice(config: AnimationSettings, choice: TranslationLoadingStyleChoice): void {
  if (choice !== 'none') config.translationLoadingStyle = choice
  config.animations = choice !== 'none'
}

/** 未知或缺失配置回到柔和圆环；已保存的具象样式与随机模式保持不变。 */
export function normalizeTranslationLoadingStyle(value: unknown): TranslationLoadingStyle {
  return isConcreteTranslationLoadingStyle(value) || isRandomTranslationLoadingStyle(value)
    ? value
    : DEFAULT_TRANSLATION_LOADING_STYLE
}

function getLocalDayNumber(date: Date): number {
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000)
}

function mixUint32(seed: number): number {
  let value = seed >>> 0
  value = Math.imul(value ^ (value >>> 16), 0x85ebca6b) >>> 0
  value = Math.imul(value ^ (value >>> 13), 0xc2b2ae35) >>> 0
  return (value ^ (value >>> 16)) >>> 0
}

/** 按本地自然日在 23 种具象样式中做确定性洗牌轮换，同一天跨页一致且每周期不重复。 */
export function pickDailyTranslationLoadingStyle(date: Date = new Date()): ConcreteTranslationLoadingStyle {
  const count = translationLoadingStyleOptions.length
  const dayNumber = getLocalDayNumber(date)
  const cycle = Math.floor(dayNumber / count)
  const offset = ((dayNumber % count) + count) % count
  const indices = Array.from({length: count}, (_, index) => index)
  let state = mixUint32(cycle ^ 0x9e3779b9)
  for (let index = count - 1; index > 0; index -= 1) {
    state = mixUint32(state + index)
    const swapIndex = state % (index + 1)
    const current = indices[index]
    indices[index] = indices[swapIndex]
    indices[swapIndex] = current
  }
  return translationLoadingStyleOptions[indices[offset]].value
}

/** 从 23 种具象样式中随机挑选一款；提供上次样式时避免连续两次完全重复。 */
export function pickRandomTranslationLoadingStyle(
  random: () => number = Math.random,
  exclude?: ConcreteTranslationLoadingStyle,
): ConcreteTranslationLoadingStyle {
  const pool = exclude
    ? translationLoadingStyleOptions.filter(option => option.value !== exclude)
    : translationLoadingStyleOptions
  const raw = random()
  const clamped = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 0.999999999999) : 0
  return pool[Math.floor(clamped * pool.length)].value
}

export interface ResolveTranslationLoadingStyleOptions {
  date?: Date
  random?: () => number
  previousStyle?: ConcreteTranslationLoadingStyle
}

/** 将配置样式解析为可直接渲染的具象样式；动态模式按每日或每次策略解析。 */
export function resolveTranslationLoadingStyle(
  value: unknown,
  options: ResolveTranslationLoadingStyleOptions = {},
): ConcreteTranslationLoadingStyle {
  const normalized = normalizeTranslationLoadingStyle(value)
  if (normalized === 'daily-random') return pickDailyTranslationLoadingStyle(options.date)
  if (normalized === 'each-random') return pickRandomTranslationLoadingStyle(options.random, options.previousStyle)
  return normalized
}
