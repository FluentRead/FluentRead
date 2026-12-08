/**
 * @file tests/informationHighlightSettingsLifecycle.test.ts
 * 文件职责：验证智能高亮独立设置分组的真实父子模板、状态摘要、实时预览联动、划词停用提示与失活归属。
 * 主要内容：执行 Settings、Preferences、Preview、FieldHelp 与 SettingsDisclosure 的 Vue setup 和客户端模板，覆盖纯本地原理说明、无模式/无模型卡简洁结构、快捷键冲突校验、六套配色与三档浓度、浅/深背景切换、原文对比与实时高亮计数、点击翻译在划词停用时的内联提示，以及配置替换、隐藏、缓存停用与卸载后的旧回调失效。
 * 模块边界：使用受控 Element Plus 展示端口与 Linkedom 节点树；不发起任何后台/模型消息，不把受控提示端口视为真实浏览器的浮层交互或排版证据。
 */
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {parseHTML} from 'linkedom'
import vue from '@vitejs/plugin-vue'
import {createServer, type ViteDevServer} from 'vite'
import {compileScript, compileTemplate, parse} from 'vue/compiler-sfc'
import ts from 'typescript'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {Config} from '@/src/core/config/model'
import {INFORMATION_HIGHLIGHT_COLORS, INFORMATION_HIGHLIGHT_PALETTES, informationHighlightOpacity} from '@/src/features/information-highlight/domain/public'

const runtime = createRequire(import.meta.url)('vue') as typeof import('vue')
const key = '__fluentReadInformationHighlightSettingsLifecycle'
const folder = 'src/features/settings/ui/'
const realComponents = ['InformationHighlightSettings', 'InformationHighlightPreferences', 'InformationHighlightPreview', 'FieldHelp', 'SettingsDisclosure']
let server: ViteDevServer | undefined, app: import('vue').App | undefined
let document: Document, props: {config: Config; active?: boolean}
let shown: import('vue').Ref<boolean>, events: Map<Element, Record<string, any>>
const tooltips: {props: Record<string, any>; hide: ReturnType<typeof vi.fn>; onClose: ReturnType<typeof vi.fn>}[] = []
const previewStory = '阅读长篇文章时，常见背景说明会在多段反复出现，容易分散视线。跨段 TF-IDF 会在浏览器本地扫描多段内容，将 ADHD 注意力辅助、WebGPU 管线与 128 ms 指标标得更清晰，café 👨‍👩‍👧‍👦。\n\n与此同时，文章中反复出现的通用背景说明会自动淡化，只需 0 MB 下载与 100% 离线计算即可在网页和 PDF 阅读器中即时生效，并保持 WCAG 暗色可读性。'
const Tooltip = runtime.defineComponent({props: {content: String, trigger: [Array, String], disabled: Boolean, teleported: Boolean, persistent: Boolean,
  showAfter: Number, hideAfter: Number, placement: String, effect: String, popperClass: String}, setup(props, {slots, expose}) {
  const hide = vi.fn(), onClose = vi.fn(); tooltips.push({props, hide, onClose}); expose({hide, onClose})
  return () => runtime.h('span', {'data-tooltip-port': ''}, [slots.default?.(), runtime.h('span', {'data-tooltip-content-port': '', class: props.popperClass}, slots.content ? slots.content() : props.content)])
}})
const Dialog = runtime.defineComponent({inheritAttrs: false, props: {modelValue: Boolean, closeOnPressEscape: {type: Boolean, default: true}, closeOnClickModal: Boolean},
  emits: ['update:modelValue', 'close'], setup(props, {attrs, slots, emit}) {
    return () => props.modelValue ? runtime.h('div', {...attrs, 'data-controlled-dialog': '', onKeydown: (event: {key: string}) => {
      if (event.key === 'Escape' && props.closeOnPressEscape) {emit('update:modelValue', false); emit('close')}
    }}, [slots.header?.(), slots.default?.(), slots.footer?.()]) : null
  }})
const warnings = vi.fn()
const send = vi.fn()

async function settle() {for (let i = 0; i < 8; i++) {await Promise.resolve(); await runtime.nextTick()}}
function element(selector: string): Element {const current = document.querySelector(selector); expect(current, selector).not.toBeNull(); return current!}
function event(selector: string, name = 'onClick'): (...args: unknown[]) => unknown {
  const callback = events.get(element(selector))?.[name]; expect(callback, `${selector} ${name}`).toBeTypeOf('function'); return callback
}
async function openHotkeyRecorder() {
  event('[data-information-highlight-hotkey]')()
  await vi.waitFor(() => element('[data-highlight-hotkey-recorder]'))
}

beforeEach(async () => {
  send.mockReset(); warnings.mockClear(); events = new Map(); tooltips.length = 0
  document = parseHTML('<html><body><div id="app"></div></body></html>').document as unknown as Document
  vi.stubGlobal('document', document); vi.stubGlobal('ShadowRoot', class ShadowRoot {}); Object.assign(globalThis, {[key]: {send, Tooltip, Dialog, previewStory, warnings}})
  server = await createServer({appType: 'custom', configFile: false, logLevel: 'silent', root: process.cwd(),
    resolve: {alias: {'@': resolve(process.cwd())}}, ssr: {noExternal: ['webextension-polyfill', 'element-plus']},
    server: {hmr: false, middlewareMode: true, watch: null}, plugins: [{name: 'information-highlight-settings-controlled-ports', enforce: 'pre', resolveId(id) {
      if (id === 'webextension-polyfill') return '\0highlight-settings-browser'
      if (/\/src\/ui\/i18n(?:\.ts)?$/u.test(id)) return '\0highlight-settings-i18n'
      if (id === 'element-plus') return '\0highlight-settings-options'
      if (id.endsWith('/CustomHotkeyInput.vue')) return '\0highlight-settings-hotkey'
      if (id.endsWith('.vue') && !realComponents.some(name => id.endsWith(`/${name}.vue`))) return '\0highlight-settings-display'
      return null
    }, load(id) {
      if (id === '\0highlight-settings-browser') return `export default {runtime: {sendMessage: globalThis.${key}.send}}`
      if (id === '\0highlight-settings-i18n') return `export const useUiI18n = () => ({t: (key, params) => key === 'informationHighlight.preview.story' ? globalThis.${key}.previewStory : params ? key + ' ' + JSON.stringify(params) : key});`
      if (id === '\0highlight-settings-options') return `import {h} from 'vue';export const ElMessage = {warning: globalThis.${key}.warnings}; export const ElSwitch = {inheritAttrs: false, setup(_, {attrs}) {return () => h('button', attrs)}}; export const ElTooltip = globalThis.${key}.Tooltip; export const ElDialog = globalThis.${key}.Dialog;`
      if (id === '\0highlight-settings-hotkey') return "import {h} from 'vue'; export default {inheritAttrs: false, setup(_, {attrs}) {return () => h('div', {...attrs, 'data-highlight-hotkey-recorder': ''})}};"
      if (id === '\0highlight-settings-display') return 'export default {render: () => null};'
      return null
    }}, vue()]})
})
afterEach(async () => {
  app?.unmount(); app = undefined; await settle(); await server?.close(); server = undefined
  delete (globalThis as Record<string, unknown>)[key]; vi.unstubAllGlobals()
})

async function compile(relative: string) {
  const filename = resolve(relative), {descriptor} = parse(readFileSync(filename, 'utf8'), {filename})
  const script = compileScript(descriptor, {id: 'information-highlight-settings-client'})
  const template = compileTemplate({source: descriptor.template!.content, filename, id: 'information-highlight-settings-client',
    compilerOptions: {mode: 'function', cacheHandlers: true, bindingMetadata: script.bindings, expressionPlugins: ['typescript']}})
  expect(template.errors).toEqual([])
  const component = (await server!.ssrLoadModule(`/${relative}`)).default; component.ssrRender = undefined
  component.render = new Function('Vue', ts.transpileModule(template.code, {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText)(runtime)
  return component
}

async function mount(active: boolean | undefined = true) {
  await server!.ssrLoadModule('/src/ui/components/CustomHotkeyInput.vue')
  for (const name of realComponents.filter(name => name !== 'InformationHighlightSettings')) {
    await compile(`${folder}${name === 'SettingsDisclosure' || name === 'FieldHelp' ? 'components/' : ''}${name}.vue`)
  }
  const component = await compile(`${folder}InformationHighlightSettings.vue`)
  props = runtime.reactive({config: new Config(), active}); props.config.on = false
  props.config.informationHighlight = {enabled: false, hotkey: 'Alt+H', hotkeyEnabled: true, mode: 'keywords', density: 'high', color: 'blue', style: 'underline', intensity: 'standard'}; shown = runtime.ref(true)
  const renderer = runtime.createRenderer<Node, Element>({patchProp(el, name, _previous, value) {
    const handlers = events.get(el) || {}; events.set(el, handlers)
    if (/^on[A-Z]/u.test(name) || name === 'validate') {handlers[name] = value; return}
    if (name === 'class') {el.setAttribute('class', value || ''); return}
    if (name === 'style') {const style = (el as HTMLElement).style; style.cssText = ''; Object.assign(style, value || {}); return}
    if (value === false || value === undefined || value === null) el.removeAttribute(name); else el.setAttribute(name, String(value))
  }, insert: (child, parent, anchor = null) => parent.insertBefore(child, anchor), remove: child => child.parentNode?.removeChild(child),
    createElement: tag => document.createElement(tag), createText: text => document.createTextNode(text), createComment: text => document.createComment(text),
    setText: (node, text) => {node.nodeValue = text}, setElementText: (el, text) => {el.textContent = text},
    parentNode: node => node.parentNode as Element | null, nextSibling: node => node.nextSibling, querySelector: selector => document.querySelector(selector),
    setScopeId: (el, id) => el.setAttribute(id, ''), cloneNode: node => node.cloneNode(true), insertStaticContent: (html, parent, anchor) => {
      const template = document.createElement('template'); template.innerHTML = html
      const first = template.content.firstChild!, last = template.content.lastChild!; parent.insertBefore(template.content, anchor); return [first, last]
    }})
  app = renderer.createApp({setup: () => () => runtime.h(runtime.KeepAlive, null, {default: () => shown.value
    ? runtime.h(component, props) : runtime.h({render: () => null}, {key: 'other'})})})
  app.provide(runtime.ssrContextKey, {modules: new Set<string>()}); app.config.warnHandler = () => {}
  app.mount(document.getElementById('app')!); await settle()
}

describe('信息高亮设置真实父子模板与生命周期', () => {
  it('纯本地设置卡不再渲染模式选择器、论文链接或本地模型卡，全程零后台消息', async () => {
    await mount()
    expect(document.querySelector('[data-information-highlight-mode-select]')).toBeNull()
    expect(document.querySelector('[data-information-highlight-models]')).toBeNull()
    expect(document.querySelector('[data-testid="information-highlight-model-card"]')).toBeNull()
    expect(document.querySelector('.information-highlight-paper')).toBeNull()
    expect(element('[data-tooltip-content-port]').textContent?.trim()).toBe('informationHighlight.principle.help')
    expect(send).not.toHaveBeenCalled()
  })

  it.each([true, false])('点选已预留时拒绝高亮启用和改键，全局开关 %s 不释放已配置组合', async on => {
    await mount(); props.config.on = on; props.config.selectionTranslatorMode = 'bilingual'; props.config.disableSelectionTranslator = false
    props.config.selectionClickSelectEnabled = true; props.config.selectionClickSelectHotkey = 'Alt+Shift+S'; await settle()
    await openHotkeyRecorder()
    const validate = event('[data-highlight-hotkey-recorder]', 'validate')
    expect(validate('shift+alt+s')).toBe('informationHighlight.hotkey.conflict')
    event('[data-highlight-hotkey-recorder]', 'onConfirm')('Alt+Shift+S'); await settle()
    expect(props.config.informationHighlight.hotkey).toBe('Alt+H'); expect(document.querySelector('[data-highlight-hotkey-recorder]')).not.toBeNull()
    event('[data-highlight-hotkey-recorder]', 'onCancel')(); await settle()
    props.config.informationHighlight = {...props.config.informationHighlight, hotkeyEnabled: false, hotkey: 'Alt+Shift+S'}; await settle()
    event('[data-information-highlight-hotkey-enabled]', 'onUpdate:modelValue')(true); await settle()
    expect(props.config.informationHighlight.hotkeyEnabled).toBe(false); expect(props.config.selectionClickSelectEnabled).toBe(true)
    expect(warnings).toHaveBeenCalledWith('informationHighlight.hotkey.conflict')
    expect(element('[data-information-highlight-hotkey]').hasAttribute('disabled')).toBe(false)
    await openHotkeyRecorder()
    expect(event('[data-highlight-hotkey-recorder]', 'validate')('Alt+Shift+S')).toBe('')
    event('[data-highlight-hotkey-recorder]', 'onConfirm')('Alt+J'); await settle()
    event('[data-information-highlight-hotkey-enabled]', 'onUpdate:modelValue')(true); await settle()
    expect(props.config.informationHighlight).toMatchObject({hotkeyEnabled: true, hotkey: 'Alt+J', enabled: false})
  })

  it('高亮停用草稿重新启用时必须再次校验当前点选组合，关闭点选后可恢复', async () => {
    await mount(); props.config.selectionTranslatorMode = 'bilingual'; props.config.disableSelectionTranslator = false
    props.config.selectionClickSelectEnabled = true; props.config.selectionClickSelectHotkey = 'Alt+Shift+S'
    props.config.informationHighlight = {...props.config.informationHighlight, hotkeyEnabled: false, hotkey: 'Alt+Shift+S'}; await settle()
    event('[data-information-highlight-hotkey-enabled]', 'onUpdate:modelValue')(true); await settle()
    expect(props.config.informationHighlight.hotkeyEnabled).toBe(false); expect(warnings).toHaveBeenCalledWith('informationHighlight.hotkey.conflict')
    props.config.selectionClickSelectEnabled = false; await settle()
    event('[data-information-highlight-hotkey-enabled]', 'onUpdate:modelValue')(true); await settle()
    expect(props.config.informationHighlight.hotkeyEnabled).toBe(true)
  })

  it.each(['preference-off', 'selection-disabled', 'selection-legacy-disabled'] as const)('%s 释放点选保留键，高亮启用不误拦停用的划词组合', async reason => {
    await mount(); props.config.selectionClickSelectEnabled = reason !== 'preference-off'
    props.config.selectionTranslatorMode = reason === 'selection-disabled' ? 'disabled' : 'bilingual'
    props.config.disableSelectionTranslator = reason === 'selection-legacy-disabled'
    props.config.selectionClickSelectHotkey = 'Alt+Shift+S'; props.config.selectionTranslatorTrigger = 'custom'; props.config.customSelectionTranslatorHotkey = reason === 'preference-off' ? 'Alt+X' : 'Alt+Shift+S'
    props.config.informationHighlight = {...props.config.informationHighlight, hotkey: 'Alt+Shift+S', hotkeyEnabled: false}; await settle()
    event('[data-information-highlight-hotkey-enabled]', 'onUpdate:modelValue')(true); await settle()
    expect(props.config.informationHighlight.hotkeyEnabled).toBe(true); expect(warnings).not.toHaveBeenCalled()
  })

  it('划词翻译关闭时在点击高亮词翻译下显示柔和提示，开启划词翻译后自动隐藏', async () => {
    await mount()
    props.config.selectionTranslatorMode = 'bilingual'; props.config.disableSelectionTranslator = false; await settle()
    expect(document.querySelector('[data-information-highlight-selection-disabled-hint]')).toBeNull()
    props.config.selectionTranslatorMode = 'disabled'; await settle()
    expect(element('[data-information-highlight-selection-disabled-hint]').textContent?.trim()).toBe('informationHighlight.clickToTranslate.selectionDisabledHint')
    props.config.selectionTranslatorMode = 'bilingual'; props.config.disableSelectionTranslator = true; await settle()
    expect(element('[data-information-highlight-selection-disabled-hint]').textContent?.trim()).toBe('informationHighlight.clickToTranslate.selectionDisabledHint')
    props.config.disableSelectionTranslator = false; await settle()
    expect(document.querySelector('[data-information-highlight-selection-disabled-hint]')).toBeNull()
  })

  it('六套配色直接呈现真实浓淡色阶，单击后即时预览并只保存阅读偏好', async () => {
    await mount(); event('[data-information-highlight-style="heatmap"]')(); await settle()
    expect(document.querySelectorAll('[data-information-highlight-color]')).toHaveLength(6)
    expect(document.querySelectorAll('[data-information-highlight-style]')).toHaveLength(3)
    for (const color of INFORMATION_HIGHLIGHT_COLORS) {
      const button = element(`[data-information-highlight-color="${color}"]`), shades = [...button.querySelectorAll('[data-information-highlight-palette-sample]')]
      expect(shades).toHaveLength(5)
      expect(new Set(shades.map(shade => shade.getAttribute('style'))).size).toBe(5)
      event(`[data-information-highlight-color="${color}"]`)(); await settle()
      expect(props.config.informationHighlight.color).toBe(color)
      expect(button.getAttribute('aria-pressed')).toBe('true'); expect(button.querySelector('svg')).not.toBeNull()
      expect(document.querySelectorAll('[data-information-highlight-color][aria-pressed="true"]')).toHaveLength(1)
      const preview = element('[data-testid="information-highlight-preview"]') as HTMLElement
      expect(preview.getAttribute('data-information-highlight-preview-color')).toBe(color)
      expect(preview.style.getPropertyValue('--highlight-preview-rgb')).toBe(INFORMATION_HIGHLIGHT_PALETTES[color].rgb)
    }
    expect(send).not.toHaveBeenCalled(); expect(props.config.on).toBe(false)
  })

  it('开关开启前需二次确认，确认后写入偏好，关闭直接生效；停用、缓存或配置替换后旧回调失效', async () => {
    await mount(); const control = element('[data-information-highlight-enabled]')
    expect(control.getAttribute('aria-label')).toBe('informationHighlight.enabled')
    const toggle = event('[data-information-highlight-enabled]', 'onUpdate:modelValue')
    toggle(true); await settle()
    expect(props.config.informationHighlight.enabled).toBe(false)
    const dialog = element('[data-information-highlight-enabled-dialog]')
    expect(dialog.textContent).toContain('informationHighlight.enabled.confirmTitle')
    expect(dialog.textContent).toContain('informationHighlight.enabled.confirmBody')
    expect(element('[data-information-highlight-enabled-confirm]').textContent).toBe('informationHighlight.enabled.confirmAction')
    expect(element('[data-information-highlight-enabled]').hasAttribute('disabled')).toBe(true)
    const confirm = event('[data-information-highlight-enabled-confirm]')
    confirm(); confirm(); await settle()
    expect(document.querySelector('[data-information-highlight-enabled-dialog]')).toBeNull()
    expect(props.config.informationHighlight).toEqual({enabled: true, hotkey: 'Alt+H', hotkeyEnabled: true, mode: 'keywords', density: 'high', color: 'blue', style: 'underline', intensity: 'standard'})
    const clickControl = element('[data-information-highlight-click-to-translate]')
    expect(clickControl.getAttribute('aria-label')).toBe('informationHighlight.clickToTranslate')
    event('[data-information-highlight-click-to-translate]', 'onUpdate:modelValue')(true); await settle(); expect(props.config.informationHighlight.clickToTranslate).toBe(true)
    const toggleClick = event('[data-information-highlight-click-to-translate]', 'onUpdate:modelValue')
    toggleClick(false); await settle(); expect(props.config.informationHighlight).not.toHaveProperty('clickToTranslate')
    const latestToggle = event('[data-information-highlight-enabled]', 'onUpdate:modelValue')
    const latestToggleClick = event('[data-information-highlight-click-to-translate]', 'onUpdate:modelValue')
    props.active = false; await settle(); latestToggle(false); latestToggleClick(true); expect(props.config.informationHighlight.enabled).toBe(true); expect(props.config.informationHighlight).not.toHaveProperty('clickToTranslate')
    props.active = true; await settle()
    event('[data-information-highlight-enabled]', 'onUpdate:modelValue')(false); await settle()
    expect(props.config.informationHighlight.enabled).toBe(false); expect(document.querySelector('[data-information-highlight-enabled-dialog]')).toBeNull()
    const beforeCache = event('[data-information-highlight-color="mint"]')
    shown.value = false; await settle(); beforeCache(); expect(props.config.informationHighlight.color).toBe('blue')
    shown.value = true; await settle(); beforeCache(); expect(props.config.informationHighlight.color).toBe('blue')
    event('[data-information-highlight-color="mint"]')(); await settle(); expect(props.config.informationHighlight.color).toBe('mint')
    expect(send).not.toHaveBeenCalled()
  })

  it.each(['cancel', 'close', 'escape'] as const)('开启自动高亮二次确认通过 %s 取消时保持关闭，缓存确认按钮失效', async reason => {
    await mount()
    event('[data-information-highlight-enabled]', 'onUpdate:modelValue')(true); await settle()
    const oldConfirm = event('[data-information-highlight-enabled-confirm]')
    if (reason === 'escape') event('[data-controlled-dialog]', 'onKeydown')({key: 'Escape'})
    else event(`[data-information-highlight-enabled-${reason}]`)()
    await settle()
    expect(document.querySelector('[data-information-highlight-enabled-dialog]')).toBeNull()
    expect(props.config.informationHighlight.enabled).toBe(false)
    oldConfirm(); await settle()
    expect(props.config.informationHighlight.enabled).toBe(false); expect(send).not.toHaveBeenCalled()
  })

  it.each(['configuration', 'preferences', 'hidden', 'cached', 'unmounted'] as const)('开启自动高亮二次确认在 %s 变更后撤销，旧确认和取消不干扰新弹窗', async reason => {
    await mount()
    event('[data-information-highlight-enabled]', 'onUpdate:modelValue')(true); await settle()
    const oldConfirm = event('[data-information-highlight-enabled-confirm]'), oldCancel = event('[data-information-highlight-enabled-cancel]')
    if (reason === 'configuration') {const next = new Config(); next.on = false; next.informationHighlight = {...props.config.informationHighlight}; props.config = next}
    else if (reason === 'preferences') props.config.informationHighlight = {...props.config.informationHighlight, color: 'mint'}
    else if (reason === 'hidden') props.active = false
    else if (reason === 'cached') shown.value = false
    else {app!.unmount(); app = undefined}
    await settle()
    expect(document.querySelector('[data-information-highlight-enabled-dialog]')).toBeNull()
    oldConfirm(); await settle(); expect(props.config.informationHighlight.enabled).toBe(false)
    if (reason === 'unmounted') return
    if (reason === 'hidden') props.active = true; else if (reason === 'cached') shown.value = true
    await settle()
    event('[data-information-highlight-enabled]', 'onUpdate:modelValue')(true); await settle()
    oldCancel(); await settle()
    expect(document.querySelector('[data-information-highlight-enabled-dialog]')).not.toBeNull()
    oldConfirm(); await settle(); expect(props.config.informationHighlight.enabled).toBe(false)
    event('[data-information-highlight-enabled-confirm]')(); await settle()
    expect(props.config.informationHighlight.enabled).toBe(true)
    expect(document.querySelector('[data-information-highlight-enabled-dialog]')).toBeNull()
  })

  it('颜色浓度三档与浅/深背景切换即时改变预览透明度，且背景切换不修改配置', async () => {
    await mount(); event('[data-information-highlight-style="heatmap"]')(); await settle()
    expect(document.querySelectorAll('[data-information-highlight-intensity]')).toHaveLength(3)
    const top = () => Math.max(...[...document.querySelectorAll('[data-information-highlight-preview-level]')].map(mark => Number((mark as HTMLElement).style.getPropertyValue('--highlight-preview-opacity'))))
    const seen: number[] = []
    for (const intensity of ['soft', 'standard', 'strong'] as const) {
      event(`[data-information-highlight-intensity="${intensity}"]`)(); await settle()
      expect(props.config.informationHighlight.intensity).toBe(intensity)
      expect(element(`[data-information-highlight-intensity="${intensity}"]`).getAttribute('aria-pressed')).toBe('true')
      expect(document.querySelectorAll('[data-information-highlight-intensity][aria-pressed="true"]')).toHaveLength(1)
      expect(top()).toBe(informationHighlightOpacity('heatmap', 7, intensity, false)); seen.push(top())
      expect(element('[data-information-highlight-color="rose"] [data-information-highlight-palette-sample]:last-child').getAttribute('style')).toContain(String(informationHighlightOpacity('heatmap', 7, intensity)))
    }
    expect(seen[0]).toBeLessThan(seen[1]); expect(seen[1]).toBeLessThan(seen[2])
    const saved = JSON.stringify(props.config.informationHighlight)
    event('button[data-information-highlight-preview-surface="dark"]')(); await settle()
    expect(element('[data-testid="information-highlight-preview"]').getAttribute('data-information-highlight-preview-surface')).toBe('dark')
    expect(top()).toBe(informationHighlightOpacity('heatmap', 7, 'strong', true))
    event('button[data-information-highlight-preview-surface="light"]')(); await settle()
    expect(element('[data-testid="information-highlight-preview"]').getAttribute('data-information-highlight-preview-surface')).toBe('light')
    expect(JSON.stringify(props.config.informationHighlight)).toBe(saved)
    expect(send).not.toHaveBeenCalled()
  })

  it('预览可切换到未高亮的原文对比并实时更新标注数，文字完全相同且不写配置', async () => {
    await mount(); event('[data-information-highlight-style="heatmap"]')(); await settle()
    const passage = () => [...document.querySelectorAll('.highlight-preview-text')].map(paragraph => paragraph.textContent).join('\n\n')
    const marks = () => document.querySelectorAll('[data-information-highlight-preview-level]').length
    const before = marks(), saved = JSON.stringify(props.config.informationHighlight); expect(before).toBeGreaterThan(0)
    expect(element('[data-information-highlight-preview-view="highlighted"]').getAttribute('aria-pressed')).toBe('true')
    expect(element('[data-information-highlight-preview-summary]').textContent).toBe(`informationHighlight.preview.summary {"count":${before}}`)
    event('[data-information-highlight-preview-view="original"]')(); await settle()
    expect(marks()).toBe(0); expect(passage()).toBe(previewStory)
    expect(element('[data-information-highlight-preview-view="original"]').getAttribute('aria-pressed')).toBe('true')
    expect(element('.highlight-preview-legend').getAttribute('class')).toContain('is-hidden')
    expect(element('[data-information-highlight-preview-summary]').textContent).toBe('informationHighlight.preview.localNote')
    event('[data-information-highlight-preview-view="highlighted"]')(); await settle()
    expect(marks()).toBe(before); expect(passage()).toBe(previewStory); expect(JSON.stringify(props.config.informationHighlight)).toBe(saved); expect(send).not.toHaveBeenCalled()
  })

  it('热力预览按密度改变覆盖与浓淡，切换三种样式保留完整示意原文和 Unicode', async () => {
    await mount(); event('[data-information-highlight-style="heatmap"]')(); await settle()
    const passage = () => [...document.querySelectorAll('.highlight-preview-text')].map(paragraph => paragraph.textContent).join('\n\n')
    const marks = () => [...document.querySelectorAll('[data-information-highlight-preview-level]')]
    const counts: number[] = []
    for (const density of ['low', 'medium', 'high']) {
      event(`[data-information-highlight-density="${density}"]`)(); await settle(); counts.push(marks().length)
      expect(passage()).toBe(previewStory)
      expect(element('[data-testid="information-highlight-preview"]').getAttribute('data-information-highlight-preview-density')).toBe(density)
    }
    expect(counts[0]).toBeLessThan(counts[1]); expect(counts[1]).toBeLessThan(counts[2])
    expect(new Set(marks().map(mark => mark.getAttribute('data-information-highlight-preview-level'))).size).toBeGreaterThan(3)
    for (const mark of marks()) {
      const level = Number(mark.getAttribute('data-information-highlight-preview-level'))
      expect(String((mark as HTMLElement).style.getPropertyValue('--highlight-preview-opacity'))).toBe(String(informationHighlightOpacity('heatmap', level, 'standard', false)))
    }
    expect(document.querySelector('.highlight-preview-legend')).not.toBeNull()
    for (const style of ['background', 'underline']) {
      event(`[data-information-highlight-style="${style}"]`)(); await settle()
      expect(passage()).toBe(previewStory); expect(document.querySelector('.highlight-preview-legend')).toBeNull()
      expect(element('[data-testid="information-highlight-preview"]').getAttribute('data-information-highlight-preview-style')).toBe(style)
      expect(marks().every(mark => String((mark as HTMLElement).style.getPropertyValue('--highlight-preview-opacity')) === String(informationHighlightOpacity(style as 'background' | 'underline', 7, 'standard', false)))).toBe(true)
    }
    expect(element('[data-information-highlight-preview-summary]').textContent).toBe(`informationHighlight.preview.summary {"count":${marks().length}}`)
    expect(send).not.toHaveBeenCalled(); expect(props.config.on).toBe(false)
  })

  it('折叠卡片保留标题、说明与动态自动开启状态摘要，支持自动开启与快捷键组合展示', async () => {
    await mount()
    const summary = element('#information-highlight-settings .settings-disclosure-summary')
    expect(summary.querySelector('strong')?.textContent).toBe('informationHighlight.title')
    expect(summary.querySelector('small')?.textContent).toBe('informationHighlight.description')
    expect(summary.querySelector('.settings-disclosure-status')?.textContent?.trim()).toBe('Alt+H')
    props.config.informationHighlight = {...props.config.informationHighlight, enabled: true}; await settle()
    expect(summary.querySelector('.settings-disclosure-status')?.textContent?.trim()).toBe('informationHighlight.status.autoOn · Alt+H')
    props.config.informationHighlight = {...props.config.informationHighlight, enabled: true, hotkeyEnabled: false}; await settle()
    expect(summary.querySelector('.settings-disclosure-status')?.textContent?.trim()).toBe('informationHighlight.status.autoOn')
    props.config.informationHighlight = {...props.config.informationHighlight, enabled: false, hotkeyEnabled: false}; await settle()
    expect(summary.querySelector('.settings-disclosure-status')?.textContent?.trim()).toBe('common.none')
    expect(send).not.toHaveBeenCalled(); expect(props.config.on).toBe(false)
  })
})
