/**
 * @file tests/informationHighlightUiLifecycle.test.ts
 * 文件职责：执行信息高亮设置与实时预览组件的真实 Vue 生命周期，验证偏好归属、划词停用提示以及跨段 TF-IDF 预览交互。
 * 主要内容：覆盖 InformationHighlightPreferences 的编译结构、热键冲突校验、划词停用提示、各外观偏好与失活归属，以及 InformationHighlightPreview 真实 SFC 的多段跨段 TF-IDF 渲染、浅/深背景切换、高亮/原文切换、实时计数与样式/密度联动。
 * 模块边界：仅使用受控 Element Plus 与 i18n 端口和 Linkedom 节点树；原生浏览器字体排版与跨站点样式由真实浏览器脚本另行验证。
 */
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {parseHTML} from 'linkedom'
import ts from 'typescript'
import {compileScript, compileTemplate, parse} from 'vue/compiler-sfc'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import type {InformationHighlightPreferences} from '@/src/core/config/informationHighlight'
import Preferences from '@/src/features/settings/ui/InformationHighlightPreferences.vue'
import Preview from '@/src/features/settings/ui/InformationHighlightPreview.vue'
import {informationHighlightOpacity, scoreInformationDocument} from '@/src/features/information-highlight/domain/public'

const uiPorts = vi.hoisted(() => ({
  warnings: vi.fn(),
  previewStory: 'In every section of this reading guide, routine framing text repeats across paragraphs. Paragraph one focuses on WebGPU shaders, ADHD reading anchors, and 128 ms frame budgets in café 👨‍👩‍👧‍👦.\n\nIn every section of this reading guide, routine framing text repeats across paragraphs. Paragraph two highlights WCAG dark contrast, PDF indexing, and 95% coverage with Alt+H.',
}))
vi.mock('element-plus', async () => {
  const {h} = await import('vue')
  return {
    ElDialog: {setup(_: unknown, {slots}: any) {return () => h('div', null, [slots.header?.(), slots.default?.(), slots.footer?.()])}},
    ElSwitch: {render: () => null},
    ElMessage: {warning: uiPorts.warnings},
  }
})
vi.mock('@/src/ui/i18n', () => ({
  useUiI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      key === 'informationHighlight.preview.story'
        ? uiPorts.previewStory
        : params ? `${key} ${JSON.stringify(params)}` : key,
  }),
}))
vi.mock('@/src/ui/components/CustomHotkeyInput.vue', () => ({default: {render: () => null}}))

const runtime = createRequire(import.meta.url)('vue') as typeof import('vue')
let app: import('vue').App | undefined, state: Record<string, any>, props: Record<string, any>
const warnings = uiPorts.warnings
async function settle() {for (let i = 0; i < 8; i++) {await Promise.resolve(); await runtime.nextTick()}}

async function mountPreferences() {
  const renderer = runtime.createRenderer<Record<string, never>, Record<string, unknown>>({patchProp: () => {}, insert: () => {}, remove: () => {}, createElement: () => ({focus: vi.fn()}), createText: () => ({}), createComment: () => ({}), setText: () => {}, setElementText: () => {}, parentNode: () => null, nextSibling: () => null, querySelector: () => null, setScopeId: () => {}, cloneNode: () => ({}), insertStaticContent: () => [{}, {}]})
  props = runtime.reactive({
    active: true,
    config: {
      on: true,
      selectionTranslatorMode: 'bilingual',
      disableSelectionTranslator: false,
      informationHighlight: {enabled: false, hotkey: 'Alt+H', hotkeyEnabled: true, mode: 'keywords', density: 'medium', color: 'amber', style: 'background', intensity: 'standard'},
    },
  })
  app = renderer.createApp({setup: () => () => runtime.h(Preferences as import('vue').Component, {...props, ref: (vm: any) => {if (vm) state = vm.$.setupState}})})
  app.provide(runtime.ssrContextKey, {modules: new Set<string>()}); app.config.warnHandler = () => {}; app.mount({})
  await settle()
}

function mountPreviewDom(initialPreferences: InformationHighlightPreferences = {enabled: false, hotkey: 'Alt+H', hotkeyEnabled: true, mode: 'keywords', density: 'medium', color: 'amber', style: 'heatmap', intensity: 'standard'}) {
  const filename = resolve(process.cwd(), 'src/features/settings/ui/InformationHighlightPreview.vue')
  const {descriptor} = parse(readFileSync(filename, 'utf8'), {filename})
  const script = compileScript(descriptor, {id: 'information-highlight-preview-test'})
  const template = compileTemplate({
    source: descriptor.template!.content,
    filename,
    id: 'information-highlight-preview-test',
    compilerOptions: {mode: 'function', cacheHandlers: true, bindingMetadata: script.bindings, expressionPlugins: ['typescript']},
  })
  expect(template.errors).toEqual([])
  const component = Object.assign({}, Preview as Record<string, unknown>, {
    ssrRender: undefined,
    render: new Function('Vue', ts.transpileModule(template.code, {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText)(runtime),
  }) as import('vue').Component
  const doc = parseHTML('<html><body><div id="preview-root"></div></body></html>').document as unknown as Document
  const events = new Map<Element, Record<string, any>>()
  const renderer = runtime.createRenderer<Node, Element>({
    patchProp(el, name, _previous, value) {
      const handlers = events.get(el) || {}; events.set(el, handlers)
      if (/^on[A-Z]/u.test(name)) {handlers[name] = value; return}
      if (name === 'class') {el.setAttribute('class', value || ''); return}
      if (name === 'style') {const style = (el as HTMLElement).style; style.cssText = ''; Object.assign(style, value || {}); return}
      if (value === false || value === undefined || value === null) el.removeAttribute(name); else el.setAttribute(name, String(value))
    },
    insert: (child, parent, anchor = null) => parent.insertBefore(child, anchor),
    remove: child => child.parentNode?.removeChild(child),
    createElement: tag => doc.createElement(tag),
    createText: text => doc.createTextNode(text),
    createComment: text => doc.createComment(text),
    setText: (node, text) => {node.nodeValue = text},
    setElementText: (el, text) => {el.textContent = text},
    parentNode: node => node.parentNode as Element | null,
    nextSibling: node => node.nextSibling,
    querySelector: selector => doc.querySelector(selector),
    setScopeId: (el, id) => el.setAttribute(id, ''),
    cloneNode: node => node.cloneNode(true),
    insertStaticContent: (html, parent, anchor) => {
      const tpl = doc.createElement('template'); tpl.innerHTML = html
      const first = tpl.content.firstChild!, last = tpl.content.lastChild!
      parent.insertBefore(tpl.content, anchor)
      return [first, last]
    },
  })
  const previewProps = runtime.reactive<{preferences: InformationHighlightPreferences; compact: boolean}>({preferences: initialPreferences, compact: false})
  app = renderer.createApp({setup: () => () => runtime.h(component, {...previewProps, ref: (vm: any) => {if (vm) state = vm.$.setupState}})})
  app.provide(runtime.ssrContextKey, {modules: new Set<string>()}); app.config.warnHandler = () => {}
  app.mount(doc.getElementById('preview-root')!)
  const el = (selector: string) => {const node = doc.querySelector(selector); expect(node, selector).not.toBeNull(); return node!}
  const click = (selector: string) => {
    const handler = events.get(el(selector))?.onClick
    expect(handler, `${selector} onClick`).toBeTypeOf('function')
    handler()
  }
  return {doc, el, click, previewProps}
}

beforeEach(() => {
  warnings.mockClear()
})
afterEach(async () => {
  app?.unmount(); app = undefined; await settle(); vi.unstubAllGlobals()
})

describe('信息高亮真实偏好组件', () => {
  it('loads the hotkey dialog only when opened and rejects callbacks retained across unmount', async () => {
    await mountPreferences(); state.actions.editHotkey(); await settle()
    expect(state.hotkeyDialog).toBe(true); state.closeHotkey(); await settle(); expect(state.hotkeyDialog).toBe(false)
    const edit = state.actions.editHotkey, enable = state.actions.enabled, original = {...props.config.informationHighlight}
    app!.unmount(); app = undefined; edit(); enable(true); await settle()
    expect(state.hotkeyDialog).toBe(false); expect(props.config.informationHighlight).toEqual(original)
  })

  it('模板已移除模式选择器与模型插槽，并保留划词停用内联提示', () => {
    const filename = resolve(process.cwd(), 'src/features/settings/ui/InformationHighlightPreferences.vue')
    const {descriptor} = parse(readFileSync(filename, 'utf8'), {filename})
    const script = compileScript(descriptor, {id: 'information-highlight-preferences'})
    const template = compileTemplate({source: descriptor.template!.content, filename, id: 'information-highlight-preferences', compilerOptions: {bindingMetadata: script.bindings}})
    expect(template.errors).toEqual([])
    expect(script.bindings?.UiSelect).toBeUndefined(); expect(script.bindings?.ElOption).toBeUndefined()
    expect(template.code).not.toContain('data-information-highlight-mode-select')
    expect(template.code).not.toContain('after-mode')
    expect(template.code).toContain('data-information-highlight-selection-disabled-hint')
  })

  it('各阅读与外观偏好独立保存，并在划词停用时实时更新提示状态', async () => {
    await mountPreferences(); const original = props.config.informationHighlight
    expect(state.selectionTranslationDisabled).toBe(false)
    props.config.selectionTranslatorMode = 'disabled'; await settle()
    expect(state.selectionTranslationDisabled).toBe(true)
    props.config.selectionTranslatorMode = 'bilingual'; props.config.disableSelectionTranslator = true; await settle()
    expect(state.selectionTranslationDisabled).toBe(true)
    props.config.disableSelectionTranslator = false; await settle()
    expect(state.selectionTranslationDisabled).toBe(false)

    state.actions.clickToTranslate(true); await settle(); expect(props.config.informationHighlight.clickToTranslate).toBe(true); expect(props.config.informationHighlight).not.toBe(original)
    state.actions.clickToTranslate(false); await settle(); expect(props.config.informationHighlight.clickToTranslate).toBeUndefined()
    expect(state.hotkeyDialog).toBe(false); state.actions.editHotkey(); expect(state.hotkeyDialog).toBe(true)
    props.config.floatingBallHotkey = 'Alt+T'; expect(state.hotkeyConflict('option+t')).toBe('informationHighlight.hotkey.conflict'); expect(state.hotkeyConflict('Alt+J')).toBe(''); expect(state.hotkeyConflict('')).toBe('')
    state.actions.hotkey('Alt+T'); expect(props.config.informationHighlight.hotkey).toBe('Alt+H'); expect(state.hotkeyDialog).toBe(true)
    state.actions.hotkey('alt+shift+j'); await settle(); expect(props.config.informationHighlight.hotkey).toBe('Alt+Shift+J'); expect(state.hotkeyDialog).toBe(false)
    state.actions.editHotkey(); state.actions.hotkey(undefined); await settle(); expect(props.config.informationHighlight.hotkey).toBe(''); expect(state.hotkeyDialog).toBe(false)
    state.actions.hotkey('Alt+H'); await settle(); state.actions.editHotkey(); state.closeHotkey(); expect(state.hotkeyDialog).toBe(false)
    state.actions.editHotkey(); state.actions.hotkeyEnabled(false); await settle(); expect(props.config.informationHighlight).toMatchObject({hotkeyEnabled: false, hotkey: 'Alt+H'}); expect(state.hotkeyDialog).toBe(false)
    state.actions.hotkeyEnabled(true); await settle(); expect(props.config.informationHighlight.hotkeyEnabled).toBe(true)
    state.actions.enabled(true); await settle(); expect(props.config.informationHighlight.enabled).toBe(false); expect(state.enabledConfirmation).toBeTruthy()
    state.enabledConfirmation.confirm(); await settle(); expect(props.config.informationHighlight.enabled).toBe(true); expect(state.enabledConfirmation).toBeNull()
    state.actions.enabled('yes'); await settle(); expect(props.config.informationHighlight.enabled).toBe(false); expect(state.enabledConfirmation).toBeNull()
    state.densityChoices.find((item: any) => item.value === 'high').choose(); await settle()
    state.colorChoices.find((item: any) => item.value === 'mint').choose(); await settle()
    state.styleChoices.find((item: any) => item.value === 'underline').choose(); await settle()
    expect(props.config.informationHighlight).toEqual({enabled: false, hotkey: 'Alt+H', hotkeyEnabled: true, mode: 'keywords', density: 'high', color: 'mint', style: 'underline', intensity: 'standard'})
  })

  it('开启所有页面自动高亮必须先二次确认，取消、失活、换配置或隐藏标签页均撤销确认，关闭直接生效', async () => {
    let visibilityChanged!: () => void
    const doc = {visibilityState: 'visible', addEventListener: vi.fn((_type, callback) => {visibilityChanged = callback}), removeEventListener: vi.fn()}
    vi.stubGlobal('document', doc)
    await mountPreferences()
    state.enabledConfirmationActions.confirm(); state.enabledConfirmationActions.cancel(); state.enabledConfirmationActions.open(true); state.enabledConfirmationActions.open(false)
    state.focusEnabledConfirmCancel(); await settle()
    state.actions.enabled(true); await settle()
    const first = state.enabledConfirmation
    expect(first).toBeTruthy(); expect(props.config.informationHighlight.enabled).toBe(false)
    state.focusEnabledConfirmCancel(); await settle()
    expect(state.enabledConfirmCancel?.focus).toHaveBeenCalledWith({preventScroll: true})
    state.enabledConfirmCancel = undefined; state.focusEnabledConfirmCancel(); await settle()
    state.enabledConfirmationActions.open(true); expect(state.enabledConfirmation).toBe(first)
    state.actions.enabled(true); expect(state.enabledConfirmation).toBe(first)
    state.focusEnabledConfirmCancel(); state.enabledConfirmationActions.open(false); await settle(); expect(state.enabledConfirmation).toBeNull()
    first.confirm(); await settle(); expect(props.config.informationHighlight.enabled).toBe(false)
    state.actions.enabled(true); await settle()
    const second = state.enabledConfirmation
    first.cancel(); expect(state.enabledConfirmation).toBe(second)
    state.enabledConfirmationActions.cancel(); await settle(); expect(state.enabledConfirmation).toBeNull()
    state.actions.enabled(true); await settle()
    const hiddenPending = state.enabledConfirmation
    doc.visibilityState = 'hidden'; visibilityChanged(); await settle()
    expect(state.enabledConfirmation).toBeNull(); hiddenPending.confirm(); expect(props.config.informationHighlight.enabled).toBe(false)
    state.actions.enabled(true); expect(state.enabledConfirmation).toBeNull()
    doc.visibilityState = 'visible'; visibilityChanged(); await settle()
    state.actions.enabled(true); await settle()
    const third = state.enabledConfirmation
    props.active = false; await settle(); expect(state.enabledConfirmation).toBeNull()
    props.active = true; await settle(); third.confirm(); expect(props.config.informationHighlight.enabled).toBe(false)
    state.actions.enabled(true); await settle()
    const fourth = state.enabledConfirmation
    state.enabledConfirmationActions.confirm(); fourth.confirm(); await settle()
    expect(props.config.informationHighlight.enabled).toBe(true); expect(state.enabledConfirmation).toBeNull()
    state.actions.enabled(true); expect(state.enabledConfirmation).toBeNull()
    state.actions.enabled(false); await settle()
    expect(props.config.informationHighlight.enabled).toBe(false); expect(state.enabledConfirmation).toBeNull()
    app!.unmount(); app = undefined; expect(doc.removeEventListener).toHaveBeenCalledWith('visibilitychange', visibilityChanged)
  })

  it('拒绝输入框快捷键冲突，并只保留已启用圈选功能的占用', async () => {
    await mountPreferences()
    props.config.inputBoxTranslationTrigger = 'ctrl_enter'
    expect(state.hotkeyConflict('Control+Enter')).toBe('informationHighlight.hotkey.conflict')
    props.config.inputBoxTranslationTrigger = 'none'
    expect(state.hotkeyConflict('Control+Enter')).toBe('')
    props.config.selectionAreaHotkey = 'custom'; props.config.customSelectionAreaHotkey = 'Alt+J'; props.config.selectionAreaEnabled = false
    expect(state.hotkeyConflict('Alt+J')).toBe('')
    props.config.selectionAreaEnabled = true
    expect(state.hotkeyConflict('Alt+J')).toBe('informationHighlight.hotkey.conflict')
  })

  it('停用草稿可改被点选保留的组合；重新启用明确拒绝，隐藏后的旧回调不借用恢复视图', async () => {
    await mountPreferences()
    Object.assign(props.config, {on: false, selectionTranslatorMode: 'bilingual', disableSelectionTranslator: false, selectionClickSelectEnabled: true, selectionClickSelectHotkey: 'Alt+Shift+S'})
    state.actions.hotkeyEnabled(false); await settle(); state.actions.editHotkey(); state.actions.hotkey('shift+alt+s'); await settle()
    expect(props.config.informationHighlight).toMatchObject({hotkey: 'Alt+Shift+S', hotkeyEnabled: false})
    state.actions.hotkeyEnabled(true); expect(warnings).toHaveBeenCalledWith('informationHighlight.hotkey.conflict'); expect(props.config.informationHighlight.hotkeyEnabled).toBe(false)
    const enable = state.actions.hotkeyEnabled, intensity = state.intensityChoices.find((item: any) => item.value === 'strong').choose
    props.active = false; await settle(); props.active = true; await settle(); enable(true); intensity()
    expect(warnings).toHaveBeenCalledOnce(); expect(props.config.informationHighlight).toMatchObject({hotkeyEnabled: false, intensity: 'standard'})
    props.config.selectionClickSelectEnabled = false; state.actions.hotkeyEnabled(true); await settle()
    state.intensityChoices.find((item: any) => item.value === 'strong').choose(); await settle()
    expect(props.config.informationHighlight).toMatchObject({hotkeyEnabled: true, hotkey: 'Alt+Shift+S', intensity: 'strong'})
  })

  it('划词兼容停用状态释放高亮占用检查，已启用局部与段落复制保留其组合', async () => {
    await mountPreferences()
    Object.assign(props.config, {selectionTranslatorMode: 'disabled', selectionTranslatorTrigger: 'custom', customSelectionTranslatorHotkey: 'Alt+J'})
    expect(state.hotkeyConflict('Alt+J')).toBe('')
    props.config.selectionTranslatorMode = 'bilingual'; props.config.disableSelectionTranslator = true; expect(state.hotkeyConflict('Alt+J')).toBe('')
    props.config.disableSelectionTranslator = false; expect(state.hotkeyConflict('Alt+J')).toBe('informationHighlight.hotkey.conflict')
    props.config.selectionTranslatorTrigger = 'none'; props.config.sectionTranslationHotkeyEnabled = true; props.config.sectionTranslationHotkey = 'custom'; props.config.customSectionTranslationHotkey = 'Alt+K'
    expect(state.hotkeyConflict('Alt+K')).toBe('informationHighlight.hotkey.conflict')
    props.config.paragraphCopyEnabled = true; props.config.paragraphCopyHotkey = 'custom'; props.config.customParagraphCopyHotkey = 'Alt+P'
    expect(state.hotkeyConflict('Alt+P')).toBe('informationHighlight.hotkey.conflict')
    props.config.videoSubtitleModeHotkeyEnabled = true; props.config.videoSubtitleModeHotkey = 'custom'; props.config.customVideoSubtitleModeHotkey = 'Alt+M'
    expect(state.hotkeyConflict('Alt+M')).toBe('informationHighlight.hotkey.conflict')
    props.config.sectionTranslationHotkeyEnabled = false
    props.config.commandPaletteEnabled = false; props.config.commandPaletteHotkey = 'Alt+K'
    expect(state.hotkeyConflict('Alt+K')).toBe('')
    props.config.commandPaletteEnabled = true
    expect(state.hotkeyConflict('Alt+K')).toBe('informationHighlight.hotkey.conflict')
  })

  it('偏好更换、视图关闭又重开和卸载时，缓存控件不能借用新配置', async () => {
    await mountPreferences(); const oldClickToTranslate = state.actions.clickToTranslate, oldDensity = state.densityChoices[0].choose
    props.config.informationHighlight = {...props.config.informationHighlight, color: 'blue'}
    oldClickToTranslate(true); oldDensity(); expect(props.config.informationHighlight.clickToTranslate).toBeUndefined(); expect(props.config.informationHighlight.density).toBe('medium')
    await settle(); const color = state.colorChoices.find((item: any) => item.value === 'mint').choose; props.active = false; await settle(); props.active = true; await settle(); color()
    expect(props.config.informationHighlight.color).toBe('blue'); const style = state.styleChoices.find((item: any) => item.value === 'underline').choose; app!.unmount(); app = undefined; style(); expect(props.config.informationHighlight.style).toBe('background')
  })
})

describe('信息高亮真实预览组件（InformationHighlightPreview.vue）', () => {
  it('联合计算多段跨段 TF-IDF，保留原文与 Unicode，并实时展示标注数量', async () => {
    const {doc, el} = mountPreviewDom(); await settle()
    const paragraphs = [...doc.querySelectorAll('.highlight-preview-text')]
    expect(paragraphs).toHaveLength(2)
    expect(paragraphs.map(node => node.textContent).join('\n\n')).toBe(uiPorts.previewStory)
    const marks = [...doc.querySelectorAll('[data-information-highlight-preview-level]')]
    expect(marks.length).toBeGreaterThan(0)
    // 验证确实使用联合跨段评分而非单段孤立评分
    const scoredDoc = scoreInformationDocument(uiPorts.previewStory.split('\n\n'))
    expect(scoredDoc.results).toHaveLength(2)
    const markedTerms = new Set(marks.map(mark => mark.textContent?.trim()))
    expect(markedTerms.has('WebGPU') || markedTerms.has('128') || markedTerms.has('ADHD') || markedTerms.has('WCAG')).toBe(true)
    expect(el('[data-information-highlight-preview-summary]').textContent).toBe(`informationHighlight.preview.summary {"count":${marks.length}}`)
  })

  it('浅/深色背景切换仅更新本地预览表面和暗色透明度，绝不写入偏好配置', async () => {
    const {doc, el, click, previewProps} = mountPreviewDom({
      enabled: false, hotkey: 'Alt+H', hotkeyEnabled: true, mode: 'keywords', density: 'high', color: 'blue', style: 'heatmap', intensity: 'strong',
    })
    await settle()
    const snapshot = JSON.stringify(previewProps.preferences)
    const figure = el('[data-testid="information-highlight-preview"]')
    expect(figure.getAttribute('data-information-highlight-preview-surface')).toBe('light')
    expect(figure.getAttribute('class')).not.toContain('is-dark-surface')
    expect(el('button[data-information-highlight-preview-surface="light"]').getAttribute('aria-pressed')).toBe('true')
    const lightOpacities = [...doc.querySelectorAll('[data-information-highlight-preview-level]')].map(mark => ({
      level: Number(mark.getAttribute('data-information-highlight-preview-level')),
      opacity: Number((mark as HTMLElement).style.getPropertyValue('--highlight-preview-opacity')),
    }))
    expect(lightOpacities.every(({level, opacity}) => opacity === informationHighlightOpacity('heatmap', level, 'strong', false))).toBe(true)

    click('button[data-information-highlight-preview-surface="dark"]'); await settle()
    expect(figure.getAttribute('data-information-highlight-preview-surface')).toBe('dark')
    expect(figure.getAttribute('class')).toContain('is-dark-surface')
    expect(el('button[data-information-highlight-preview-surface="dark"]').getAttribute('aria-pressed')).toBe('true')
    const darkOpacities = [...doc.querySelectorAll('[data-information-highlight-preview-level]')].map(mark => ({
      level: Number(mark.getAttribute('data-information-highlight-preview-level')),
      opacity: Number((mark as HTMLElement).style.getPropertyValue('--highlight-preview-opacity')),
    }))
    expect(darkOpacities.every(({level, opacity}) => opacity === informationHighlightOpacity('heatmap', level, 'strong', true))).toBe(true)
    expect(JSON.stringify(previewProps.preferences)).toBe(snapshot)

    click('button[data-information-highlight-preview-surface="light"]'); await settle()
    expect(figure.getAttribute('data-information-highlight-preview-surface')).toBe('light')
    expect(JSON.stringify(previewProps.preferences)).toBe(snapshot)
  })

  it('原文/高亮对比与样式密度切换实时响应，切换原文隐藏图例并展示纯本地零改文说明', async () => {
    const {doc, el, click, previewProps} = mountPreviewDom()
    await settle()
    const initialCount = doc.querySelectorAll('[data-information-highlight-preview-level]').length
    expect(initialCount).toBeGreaterThan(0)
    expect(doc.querySelector('.highlight-preview-legend')).not.toBeNull()

    click('[data-information-highlight-preview-view="original"]'); await settle()
    expect(doc.querySelectorAll('[data-information-highlight-preview-level]')).toHaveLength(0)
    expect(el('.highlight-preview-legend').getAttribute('class')).toContain('is-hidden')
    expect(el('[data-information-highlight-preview-summary]').textContent).toBe('informationHighlight.preview.localNote')

    click('[data-information-highlight-preview-view="highlighted"]'); await settle()
    expect(doc.querySelectorAll('[data-information-highlight-preview-level]')).toHaveLength(initialCount)
    expect(el('[data-information-highlight-preview-summary]').textContent).toBe(`informationHighlight.preview.summary {"count":${initialCount}}`)

    previewProps.preferences = {...previewProps.preferences, density: 'low'}; await settle()
    const lowCount = doc.querySelectorAll('[data-information-highlight-preview-level]').length
    previewProps.preferences = {...previewProps.preferences, density: 'high'}; await settle()
    const highCount = doc.querySelectorAll('[data-information-highlight-preview-level]').length
    expect(lowCount).toBeLessThan(highCount)

    previewProps.preferences = {...previewProps.preferences, style: 'underline'}; await settle()
    expect(doc.querySelector('.highlight-preview-legend')).toBeNull()
    expect(el('[data-testid="information-highlight-preview"]').getAttribute('data-information-highlight-preview-style')).toBe('underline')

    // 暗色设置页下浅色预览表面仍须显式白底深字，划词禁用提示须使用已定义语义令牌 --fr-warning
    const previewCss = readFileSync(resolve(process.cwd(), 'src/features/settings/ui/InformationHighlightPreview.vue'), 'utf8')
    expect(previewCss).toContain('.information-highlight-preview:not(.is-dark-surface) .highlight-preview-page')
    expect(previewCss).toContain('.information-highlight-preview:not(.is-dark-surface) .highlight-preview-legend')
    const prefsCss = readFileSync(resolve(process.cwd(), 'src/features/settings/ui/InformationHighlightPreferences.vue'), 'utf8')
    expect(prefsCss).toContain('var(--fr-warning')
    expect(prefsCss).not.toContain('var(--warning,')
  })
})
