/**
 * @file src/ui/interfaceAppearance.ts
 * 文件职责：把已经归一化的界面皮肤（含固定/每日随机/每次随机会话解析）和字体配置应用到扩展页面根节点，为 Popup、Sidepanel 和 Options 共享同一套界面切换入口，并持久化仅供 Popup 首帧防闪烁使用的非敏感外观提示与每次随机上次皮肤记录。
 * 主要内容：按页面注册与释放所属根节点，字体异步准备绑定原目标和当前请求；切换保留旧字体直到就绪，按文件持有并清除自己注册的 FontFace，保留共享字体，公开下载和缓存状态；提供 resolveRuntimeInterfaceSkin / resetSessionInterfaceSkin 与带模式和日期标记的 persistPopupStartupAppearance。
 * 模块边界：本文件只负责扩展自身页面的 DOM 属性与非敏感本地外观提示，不读取或保存业务配置，不影响网页内容脚本和宿主页面样式。
 */

import {
  DEFAULT_INTERFACE_SKIN_MODE,
  getInterfaceFontOption,
  getInterfaceSkinOption,
  interfaceFontOptions,
  normalizeInterfaceSkin,
  normalizeInterfaceSkinMode,
  type InterfaceFont,
  type InterfaceSkin,
} from '@/src/core/config/interfaceAppearance'
import {
  formatLocalDateKey,
  pickNextRandomInterfaceSkin,
  resolveDailyRandomInterfaceSkin,
} from '@/src/core/config/interfaceSkinRandom'
import {readonly, shallowRef} from 'vue'
import {getClearableInterfaceFontAssets, getInterfaceFontAssets, type InterfaceFontAsset, type InterfaceFontSourceId} from '@/src/core/config/interfaceFontAssets'

export interface InterfaceFontLoadState {
  font: InterfaceFont
  status: 'system' | 'loading' | 'ready' | 'error'
  loaded: number
  total: number
  source?: InterfaceFontSourceId
  persistent: boolean
}

export interface InterfaceFontLoaderDeps {
  fetch: typeof fetch
  openCache: () => Promise<Cache>
  digest: (data: ArrayBuffer) => Promise<ArrayBuffer>
  install: (asset: InterfaceFontAsset, data: ArrayBuffer) => Promise<void>
  onState: (state: InterfaceFontLoadState) => void
}

export interface InterfaceFontLoader {
  load(font: InterfaceFont, source?: InterfaceFontSourceId, retry?: boolean): Promise<void>
  loadCached(font: InterfaceFont): Promise<boolean>
  clearFont(font: InterfaceFont): Promise<void>
}

export interface InterfaceFontRuntime {
  createLoader(deps: InterfaceFontLoaderDeps): InterfaceFontLoader
  getCachedFonts(openCache: () => Promise<Cache>): Promise<InterfaceFont[]>
}

const NOOP_FONT_LOADER: InterfaceFontLoader = {
  load: async () => undefined,
  loadCached: async () => false,
  clearFont: async () => undefined,
}

let fontRuntime: InterfaceFontRuntime | null = null
let activeFontLoader: InterfaceFontLoader = NOOP_FONT_LOADER

function buildFontLoader(runtime: InterfaceFontRuntime): InterfaceFontLoader {
  return runtime.createLoader({
    fetch: (...args) => fetch(...args),
    openCache: openFontCache,
    digest: data => crypto.subtle.digest('SHA-256', data),
    install: async (asset, data) => {
      const face = new FontFace(asset.family, data, {weight: asset.weight, style: 'normal', display: 'swap'})
      await face.load()
      document.fonts.add(face)
      installedFiles.set(asset.file, face)
      availableFonts.value = [...new Set([...availableFonts.value, ...interfaceFontOptions
        .filter(font => getInterfaceFontAssets(font.value).every(item => installedFiles.has(item.file)))
        .map(font => font.value)])]
    },
    onState: state => {
      fontLoadState.value = state
      if (state.status !== 'loading') void refreshInterfaceFontAvailability()
    },
  })
}

/** 由应用组合根注入字体下载与缓存运行时，消除 src/ui 对 src/services/interfaceFonts 的静态依赖。 */
export function configureInterfaceFontRuntime(runtime: InterfaceFontRuntime | null): void {
  fontRuntime = runtime
  activeFontLoader = runtime ? buildFontLoader(runtime) : NOOP_FONT_LOADER
}

const fontLoadState = shallowRef<InterfaceFontLoadState>({font: 'system', status: 'system', loaded: 0, total: 0, persistent: true})
export const interfaceFontLoadState = readonly(fontLoadState)
const availableFonts = shallowRef<InterfaceFont[]>(['system'])
export const availableInterfaceFonts = readonly(availableFonts)
const cachedFonts = shallowRef<InterfaceFont[]>(['system'])
export const cachedInterfaceFonts = readonly(cachedFonts)
const installedFiles = new Map<string, FontFace>()
interface AppearanceRootRegistration {root: HTMLElement; released: boolean}
interface FontRequest {font: InterfaceFont; owner: AppearanceRootRegistration | null}
const requestedFonts = new WeakMap<HTMLElement, FontRequest>()
const openFontCache = async () => caches.open('fluentread-interface-fonts-v1')
let availabilityVersion = 0
const registeredAppearanceRoots = new Set<AppearanceRootRegistration>()
let activeInterfaceAppearanceRoot: AppearanceRootRegistration | null = null

/**
 * Options 页面通常把皮肤写到 document.documentElement；userscript 的完整设置页
 * 运行在 closed ShadowRoot 时，需要把同一份变量写到该 ShadowRoot 的 host。
 * 返回只释放本次注册的句柄，旧页面退出不会清除后来的页面。
 */
export function registerInterfaceAppearanceRoot(root: HTMLElement): () => void {
  const registration = {root, released: false}
  registeredAppearanceRoots.add(registration)
  activeInterfaceAppearanceRoot = registration
  return () => {
    if (registration.released) return
    registration.released = true
    registeredAppearanceRoots.delete(registration)
    if (requestedFonts.get(root)?.owner === registration) requestedFonts.delete(root)
    if (activeInterfaceAppearanceRoot === registration) {
      activeInterfaceAppearanceRoot = null
      for (const remaining of registeredAppearanceRoots) activeInterfaceAppearanceRoot = remaining
    }
  }
}

function resolveInterfaceAppearanceRoot(): HTMLElement | null {
  return activeInterfaceAppearanceRoot?.root || (typeof document !== 'undefined' ? document.documentElement : null)
}

function requestFont(target: HTMLElement, font: InterfaceFont): FontRequest {
  let owner: AppearanceRootRegistration | null = null
  for (const registration of registeredAppearanceRoots) if (registration.root === target) owner = registration
  const request = {font, owner}
  requestedFonts.set(target, request)
  return request
}

function isCurrentFontRequest(target: HTMLElement, request: FontRequest): boolean {
  return requestedFonts.get(target) === request && !request.owner?.released
}

function applyReadyFont(target: HTMLElement, request: FontRequest): void {
  if (!isCurrentFontRequest(target, request) || !getInterfaceFontAssets(request.font).every(asset => installedFiles.has(asset.file))) return
  const font = getInterfaceFontOption(request.font)
  target.dataset.interfaceFont = font.value
  target.style.setProperty('--interface-font-family', font.fontFamily)
  target.style.setProperty('--el-font-family', font.fontFamily)
}

function loadRequestedFont(target: HTMLElement, request: FontRequest, source?: InterfaceFontSourceId, retry = false): void {
  applyReadyFont(target, request)
  void activeFontLoader.load(request.font, source, retry).then(() => applyReadyFont(target, request)).catch(() => {})
}

function removeInstalledFontFiles(font: InterfaceFont): void {
  const installed = interfaceFontOptions
    .filter(option => getInterfaceFontAssets(option.value).every(asset => installedFiles.has(asset.file)))
    .map(option => option.value)
  for (const asset of getClearableInterfaceFontAssets(font, installed)) {
    const face = installedFiles.get(asset.file)
    if (face) document.fonts.delete(face)
    installedFiles.delete(asset.file)
  }
}

export async function refreshInterfaceFontAvailability(): Promise<void> {
  const version = ++availabilityVersion
  const cached = fontRuntime ? await fontRuntime.getCachedFonts(openFontCache) : ['system' as InterfaceFont]
  if (version !== availabilityVersion) return
  cachedFonts.value = cached
  const installed = interfaceFontOptions.filter(font => getInterfaceFontAssets(font.value)
    .every(asset => installedFiles.has(asset.file))).map(font => font.value)
  availableFonts.value = [...new Set([...installed, ...cached])]
}

export async function clearInterfaceFont(font: InterfaceFont): Promise<void> {
  let cleared = false
  try {
    await activeFontLoader.clearFont(font)
    cleared = true
  } finally {
    if (cleared) removeInstalledFontFiles(font)
    await refreshInterfaceFontAvailability()
  }
}

export function retryInterfaceFont(source?: InterfaceFontSourceId): void {
  const target = resolveInterfaceAppearanceRoot()
  if (!target) return
  const font = requestedFonts.get(target)?.font || fontLoadState.value.font
  loadRequestedFont(target, requestFont(target, font), source, true)
}

export const POPUP_RANDOM_LAST_SKIN_KEY = 'fluentread:popup-random-last-skin'

let sessionRandomSkin: InterfaceSkin | null = null
let memoryLastRandomSkin: InterfaceSkin | null = null

function readLastRandomSkin(): InterfaceSkin | null {
  try {
    const stored = typeof localStorage === 'undefined' ? null : localStorage.getItem(POPUP_RANDOM_LAST_SKIN_KEY)
    if (stored) {
      const option = getInterfaceSkinOption(stored)
      if (option.value === stored) {
        memoryLastRandomSkin = option.value
        return option.value
      }
    }
  } catch {
    // 存储受限时退回内存记录，不影响本次随机选肤。
  }
  return memoryLastRandomSkin
}

function writeLastRandomSkin(skin: InterfaceSkin): void {
  memoryLastRandomSkin = skin
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(POPUP_RANDOM_LAST_SKIN_KEY, skin)
  } catch {
    // 存储受限时保留内存记录，不阻断界面应用。
  }
}

export function resetSessionInterfaceSkin(): void {
  sessionRandomSkin = null
}

export interface ResolveRuntimeInterfaceSkinOptions {
  date?: Date
  forceReroll?: boolean
  random?: () => number
}

/** 按皮肤切换方式解析当前页面会话应呈现的皮肤；每次随机在同一次打开内稳定复用并跨次防重。 */
export function resolveRuntimeInterfaceSkin(
  skinValue: unknown,
  modeValue: unknown,
  options?: ResolveRuntimeInterfaceSkinOptions,
): InterfaceSkin {
  const mode = normalizeInterfaceSkinMode(modeValue)
  if (mode === 'fixed') {
    sessionRandomSkin = null
    return normalizeInterfaceSkin(skinValue)
  }
  if (mode === 'random-daily') {
    sessionRandomSkin = null
    return resolveDailyRandomInterfaceSkin(options?.date)
  }
  if (sessionRandomSkin && !options?.forceReroll) return sessionRandomSkin
  const next = pickNextRandomInterfaceSkin(readLastRandomSkin(), options?.random)
  sessionRandomSkin = next
  writeLastRandomSkin(next)
  return next
}

export function applyInterfaceSkin(value: unknown, root?: HTMLElement | null, mode?: unknown): InterfaceSkin {
  const resolved = mode === undefined ? value : resolveRuntimeInterfaceSkin(value, mode)
  const skin = getInterfaceSkinOption(resolved)
  const target = root || resolveInterfaceAppearanceRoot()
  if (target) {
    target.dataset.interfaceSkin = skin.value
    target.dataset.interfaceSkinKind = skin.kind
    target.style.setProperty('--interface-popup-width', `${skin.popupWidth}px`)
  }
  return skin.value
}

export function applyInterfaceFont(value: unknown, root?: HTMLElement | null): InterfaceFont {
  const font = getInterfaceFontOption(value)
  const target = root || resolveInterfaceAppearanceRoot()
  if (target) loadRequestedFont(target, requestFont(target, font.value))
  return font.value
}

/** 扩展专属页面在挂载前调用；只等待本地缓存，未下载字体仍在后台按需获取。 */
export async function prepareInterfaceFont(value: unknown, root?: HTMLElement | null): Promise<void> {
  const font = getInterfaceFontOption(value)
  const target = root || resolveInterfaceAppearanceRoot()
  if (!target) return
  const request = requestFont(target, font.value)
  await activeFontLoader.loadCached(font.value)
  if (isCurrentFontRequest(target, request)) loadRequestedFont(target, request)
}

export const POPUP_STARTUP_APPEARANCE_KEY = 'fluentread:popup-startup-appearance'

export function applyInterfaceTheme(dark: boolean, root?: HTMLElement | null): void {
  const target = root || resolveInterfaceAppearanceRoot()
  target?.classList.toggle('dark', dark)
}

export function applyInterfaceReducedMotion(reduced: boolean, root?: HTMLElement | null): void {
  const target = root || resolveInterfaceAppearanceRoot()
  if (!target) return
  if (reduced) target.setAttribute('data-reduced-motion', 'true')
  else target.removeAttribute('data-reduced-motion')
}

/** 仅缓存 Popup 首帧外观提示（皮肤、模式、日期键、宽度、明暗模式与画布色），不包含任何业务配置或敏感数据。 */
export function persistPopupStartupAppearance(
  skinValue: unknown,
  themeValue: unknown,
  modeValue: unknown = DEFAULT_INTERFACE_SKIN_MODE,
  date: Date = new Date(),
): void {
  try {
    if (typeof localStorage === 'undefined') return
    const mode = normalizeInterfaceSkinMode(modeValue)
    const effectiveSkinValue = mode === 'random-daily' ? resolveDailyRandomInterfaceSkin(date) : skinValue
    const skin = getInterfaceSkinOption(effectiveSkinValue)
    const theme = themeValue === 'dark' || themeValue === 'light' ? themeValue : 'auto'
    localStorage.setItem(POPUP_STARTUP_APPEARANCE_KEY, JSON.stringify({
      skin: skin.value,
      skinKind: skin.kind,
      width: skin.popupWidth,
      theme,
      mode,
      ...(mode === 'random-daily' ? {dailyDate: formatLocalDateKey(date)} : {}),
      bgLight: skin.preview.light.canvas,
      bgDark: skin.preview.dark.canvas,
      darkOnly: skin.toneMode === 'dark',
    }))
  } catch {
    // 本地存储受限时跳过启动外观提示，真实配置仍会在挂载前同步。
  }
}
