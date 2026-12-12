/**
 * @file src/ui/interfaceSkinStyles.ts
 * 文件职责：按需为 Popup 加载当前激活的 craft 工艺皮肤样式；默认经典皮肤零加载，任意工艺皮肤仅加载共享适配层与单套主题切片（~3–4 KiB）。
 * 主要内容：维护 15 套 craft 皮肤的懒加载器映射与并发去重 Promise 缓存，提供 `ensureInterfaceSkinStyles` 运行时入口与 `ON_DEMAND_CRAFT_SKIN_IDS` 契约清单。
 * 模块边界：仅负责样式模块按需导入与去重，不写入 DOM 属性或业务配置；所有 15 套皮肤真值仍唯一保留于 popup-skins-themes.css。
 */
import type {InterfaceSkin} from '@/src/core/config/interfaceAppearance';

type CssModuleLoader = () => Promise<unknown>;

const CRAFT_SKIN_THEME_LOADERS: Readonly<Partial<Record<InterfaceSkin, CssModuleLoader>>> = {
  'liquid-glass': () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=liquid-glass'),
  aurora: () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=aurora'),
  tactile: () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=tactile'),
  brutalist: () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=brutalist'),
  cyber: () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=cyber'),
  'retro-os': () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=retro-os'),
  terminal: () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=terminal'),
  editorial: () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=editorial'),
  sakura: () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=sakura'),
  matcha: () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=matcha'),
  'midnight-gold': () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=midnight-gold'),
  'swiss-minimal': () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=swiss-minimal'),
  'golden-hour': () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=golden-hour'),
  blueprint: () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=blueprint'),
  starlight: () => import('@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=starlight'),
};

let baseStylesPromise: Promise<unknown> | null = null;
const loadedCraftSkinPromises = new Map<InterfaceSkin, Promise<unknown>>();

function loadBaseStyles(): Promise<unknown> {
  if (!baseStylesPromise) {
    baseStylesPromise = import('@/src/ui/styles/interface-skins/popup-skins-base.css');
  }
  return baseStylesPromise;
}

/**
 * 确保指定界面皮肤所需的 Popup 样式已加载。
 * 默认经典皮肤（`default`）直接返回，不触发任何 craft CSS 加载；工艺皮肤按需加载共享基础层与对应单套主题切片。
 */
export function ensureInterfaceSkinStyles(skin: InterfaceSkin): Promise<void> {
  const loader = CRAFT_SKIN_THEME_LOADERS[skin];
  if (!loader) return Promise.resolve();
  let pending = loadedCraftSkinPromises.get(skin);
  if (!pending) {
    pending = Promise.all([loadBaseStyles(), loader()]).then(() => undefined);
    loadedCraftSkinPromises.set(skin, pending);
  }
  return pending as Promise<void>;
}

/** 暴露受支持的按需 craft 皮肤 ID 列表供契约测试与切片完整性校对复用。 */
export const ON_DEMAND_CRAFT_SKIN_IDS: readonly InterfaceSkin[] = Object.keys(
  CRAFT_SKIN_THEME_LOADERS,
) as InterfaceSkin[];
