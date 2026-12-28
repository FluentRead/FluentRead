import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {parseHTML} from 'linkedom'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
vi.mock('@/src/platform/browser/translationSidepanel', () => ({canOpenTranslationSidepanel: () => false}))

// 实际 SFC setup/watch/KeepAlive；原生弹窗和缓存由隔离生产扩展另验。
import * as runtime from 'vue'
import InterfaceSettings from '@/src/features/settings/ui/InterfaceSettings.vue'
import PopupPreview from '@/src/features/settings/ui/components/PopupPreview.vue'
import PopupBrandIcon from '@/src/ui/components/PopupBrandIcon.vue'
import SegmentedControl from '@/src/features/settings/ui/components/SegmentedControl.vue'
import {Config} from '@/src/core/config/model'
import {interfaceSkinOptions} from '@/src/core/config/interfaceAppearance'
import {useUiI18n} from '@/src/ui/i18n'
import {popupQuickFeatureIconPaths} from '@/src/ui/popupQuickFeatureIcons'
import {compileVueInlineFixture} from './helpers/compiledVueFixture'
let document: Document, win: any, host: HTMLElement
let app: import('vue').App, state: Record<string, any>
let props: {config: Record<string, any>; active: boolean; activePanel?: string}, visible: import('vue').Ref<boolean>
let cache: import('vue').Ref<string[]>, status: import('vue').Ref<{font: string; status: string}>
let uiLanguageRef: import('vue').Ref<string> | undefined
let capabilities: {browser: string}
const feedback = vi.fn(), clear = vi.fn(), refresh = vi.fn(), retry = vi.fn()
vi.mock('element-plus', () => ({ElMessage: (...args: unknown[]) => feedback(...args)}))
vi.mock('@/src/ui/i18n', () => ({useUiI18n: () => ({get language() {return uiLanguageRef}, t: (key: string) => key, translateLegacy: (text: string) => text})}))
vi.mock('@/src/platform/browser/capabilities', () => ({get browserCapabilities() {return capabilities}}))
vi.mock('@/src/ui/interfaceAppearance', () => ({
  get availableInterfaceFonts() {return cache},get cachedInterfaceFonts() {return cache},get interfaceFontLoadState() {return status},
  clearInterfaceFont: (...args: unknown[]) => clear(...args),refreshInterfaceFontAvailability: (...args: unknown[]) => refresh(...args),retryInterfaceFont: (...args: unknown[]) => retry(...args),
}))
vi.mock('@/src/features/settings/ui/components/SettingsPanel.vue', () => ({default: {props:['name','active'],setup:(props:any,{slots}:any)=>()=>!props.active||props.active===props.name?runtime.h('section',slots.default?.()):null}}))
vi.mock('@/src/features/settings/ui/components/SettingsGroup.vue', () => ({default: {setup(_: unknown, {slots}: any) {return () => runtime.h('div', null, [slots['heading-extra']?.(), slots.copy?.(), slots.default?.()])}}}))
vi.mock('@/src/features/settings/ui/components/SettingsItem.vue', () => ({default: {setup(_: unknown, {slots}: any) {return () => runtime.h('div', null, [slots.copy?.(), slots.default?.()])}}}))
vi.mock('@/src/features/settings/ui/components/InterfaceSkinPreview.vue', () => ({default: {setup(_: unknown, {slots}: any) {return () => runtime.h('div', null, [slots.copy?.(), slots.default?.()])}}}))
vi.mock('@/src/features/settings/ui/components/PopupLayoutPreview.vue', () => ({default: {setup(_: unknown, {slots}: any) {return () => runtime.h('div', null, [slots.copy?.(), slots.default?.()])}}}))
vi.mock('@/src/features/settings/ui/VideoSentenceLearningAppearanceSettings.vue', () => ({default: {setup(_: unknown, {slots}: any) {return () => runtime.h('div', null, [slots.copy?.(), slots.default?.()])}}}))
vi.mock('@/src/features/settings/ui/TranslationLoadingStyleSettings.vue', () => ({default: {setup(_: unknown, {slots}: any) {return () => runtime.h('div', null, [slots.copy?.(), slots.default?.()])}}}))
vi.mock('@/src/features/settings/ui/TranslationStyleSettings.vue', () => ({default: {setup(_: unknown, {slots}: any) {return () => runtime.h('div', null, [slots.copy?.(), slots.default?.()])}}}))
vi.mock('@/src/features/settings/ui/SentenceHighlightStyleSettings.vue', () => ({default: {setup(_: unknown, {slots}: any) {return () => runtime.h('div', null, [slots.copy?.(), slots.default?.()])}}}))
vi.mock('@/src/ui/components/ServiceIcon.vue', () => ({default: {setup(_: unknown, {slots}: any) {return () => runtime.h('div', null, [slots.copy?.(), slots.default?.()])}}}))
vi.mock('@/src/features/settings/ui/components/PopupLayoutPreviewItem.vue', () => ({default: {setup(_: unknown, {slots}: any) {return () => runtime.h('div', null, [slots.copy?.(), slots.default?.()])}}}))
function deferred() {let resolve!: () => void;let reject!: (error: unknown) => void
  const promise = new Promise<void>((yes, no) => {resolve = yes;reject = no});return {promise, resolve, reject}}
async function settle() {await runtime.nextTick();await runtime.nextTick()}
function mountPoint() {const root = document.createElement('div');document.body.append(root);return root}
function createTestRenderer() {
  return runtime.createRenderer<any, any>({
    patchProp(el,key,_previous,value) {
      if (/^on[A-Z]/u.test(key)) {const event=key.slice(2).toLowerCase();el.__events??=new Map();const prior=el.__events.get(event);if(prior)el.removeEventListener(event,prior);if(value){const listener=(event:Event)=>{for(const handler of Array.isArray(value)?value:[value])handler(event)};el.__events.set(event,listener);el.addEventListener(event,listener)}}
      else if(key==='style')Object.assign(el.style,value||{})
      else if(key==='value')el.value=value??''
      else if(key==='checked')el.checked=!!value
      else if(value==null||value===false&&!key.startsWith('aria-'))el.removeAttribute(key)
      else el.setAttribute(key,String(value))
    }, insert:(node,parent,anchor)=>parent.insertBefore(node,anchor||null),remove:node=>node.remove(),
    createElement:(tag,ns)=>ns==='svg'?document.createElementNS('http://www.w3.org/2000/svg',tag):document.createElement(tag),
    createText:text=>document.createTextNode(text),createComment:text=>document.createComment(text),setText:(node,text)=>{node.nodeValue=text},setElementText:(node,text)=>{node.textContent=text},
    parentNode:node=>node.parentNode,nextSibling:node=>node.nextSibling,setScopeId:(node,id)=>node.setAttribute(id,''),
    insertStaticContent(html,parent,anchor){const box=document.createElement('div');box.innerHTML=html;const first=box.firstChild!,last=box.lastChild!;while(box.firstChild)parent.insertBefore(box.firstChild,anchor||null);return[first,last]},
  })
}
function configure(app: import('vue').App) {
  app.component('el-dialog',{props:['modelValue'],emits:['update:modelValue'],setup:(props:any,{slots,emit}:any)=>()=>props.modelValue?runtime.h('section',{role:'dialog'},[runtime.h('button',{'data-dialog-dismiss':'',onClick:()=>emit('update:modelValue',false)},'Close'),slots.default?.(),slots.footer?.()]):null})
  app.component('el-button',{setup:(_:unknown,{attrs,slots}:any)=>()=>runtime.h('button',attrs,slots.default?.())})
  app.config.warnHandler=()=>{}
}
function begin(font = 'inter') {state.confirmClearFont(font)}
async function accept() {await state.performClearFont();await settle()}
async function cancel() {state.closeFontClearDialog();await settle()}
function open() {return state.fontClearDialogOpen}
function mutate(reason: string) {
  if (reason === 'hidden') props.active = false
  if (reason === 'config') props.config = {...props.config}
  if (reason === 'font') props.config.interfaceFont = 'roboto'
  if (reason === 'panel') props.activePanel = 'layout'
  if (reason === 'cached') visible.value = false
  if (reason === 'unmount') app.unmount()
}
beforeEach(async () => {
  vi.clearAllMocks()
  cache = runtime.ref(['system', 'inter', 'noto-sans-sc', 'noto-serif-sc']);status = runtime.ref({font: 'system', status: 'system'})
  clear.mockResolvedValue(undefined);refresh.mockResolvedValue(undefined);retry.mockReturnValue(undefined)
  capabilities = runtime.reactive({browser: 'chrome'})
  const parsed = parseHTML('<html><body></body></html>');document=parsed.document;win=parsed.window
  for (const [name,value] of Object.entries({document,window:win,Node:win.Node,Element:win.Element,HTMLElement:win.HTMLElement,Event:win.Event})) vi.stubGlobal(name,value)
  const component = InterfaceSettings as runtime.Component
  const renderer = createTestRenderer()
  props = runtime.reactive({active: true, config: {interfaceFont: 'inter', interfaceSkin: 'default', interfaceSkinMode: 'fixed',
    interfaceVisibility: {popupQuickFeatures: true, popupSiteRule: true, popupFooter: true},
    popupModuleOrder: ['translation', 'siteRule', 'quickFeatures', 'footer'],
    popupQuickFeatureOrder: ['hover', 'selection', 'appearance', 'image', 'document', 'highlight'],
    popupQuickFeatureVisibility: {hover: true, selection: true, appearance: false, image: true, document: true, highlight: true},
    popupInlineToolVisibility: {highlight: true, pageFont: true, displayMode: true},
    informationHighlight: {mode: 'keywords', density: 'high', color: 'mint', style: 'underline'}}})
  visible = runtime.ref(true);app = renderer.createApp({setup: () => () => runtime.h(runtime.KeepAlive, null, {default: () => visible.value
    ? runtime.h(component, {...props, ref: (vm: any) => {if (vm) state = vm.$.setupState}}) : runtime.h({render: () => null}, {key: 'other'})})})
  configure(app);host=mountPoint();app.mount(host);await settle()
})
afterEach(async () => {app?.unmount();vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs()})

it('侧边栏默认仅当前标签页，活跃时可切换范围，停用时拒绝迟到点击', async () => {
  const fixture = compileVueInlineFixture('src/features/settings/ui/components/SidepanelScopeSetting.vue', {id: 'sidepanel-scope'})
  const {default: SettingsItem} = await vi.importActual<{default: runtime.Component}>('@/src/features/settings/ui/components/SettingsItem.vue')
  const modules: Record<string, unknown> = {
    vue: runtime,
    '@/src/ui/i18n': {useUiI18n},
    './SegmentedControl.vue': {__esModule: true, default: SegmentedControl},
    './SettingsItem.vue': {__esModule: true, default: SettingsItem},
  }
  const compiled: {default?: runtime.Component} = {}
  new Function('require', 'exports', fixture.code)((name: string) => {
    if (!Object.hasOwn(modules, name)) throw new Error(`Unexpected scope setting dependency: ${name}`)
    return modules[name]
  }, compiled)
  expect(compiled.default).toBeDefined()
  const input = runtime.reactive({config: new Config(), active: true})
  const root = mountPoint()
  const scopeApp = createTestRenderer().createApp({render: () => runtime.h(compiled.default!, input)})
  scopeApp.mount(root)
  try {
    const [tab, windowOption] = root.querySelectorAll('[role="radio"]')
    expect(tab.getAttribute('aria-checked')).toBe('true')
    expect(windowOption.getAttribute('aria-checked')).toBe('false')
    windowOption.dispatchEvent(new win.Event('click'))
    await settle()
    expect(input.config.translationSidepanelScope).toBe('window')
    expect(windowOption.getAttribute('aria-checked')).toBe('true')

    input.active = false
    await settle()
    expect(tab.hasAttribute('disabled')).toBe(true)
    tab.dispatchEvent(new win.Event('click'))
    expect(input.config.translationSidepanelScope).toBe('window')

    input.active = true
    await settle()
    tab.dispatchEvent(new win.Event('click'))
    await settle()
    expect(input.config.translationSidepanelScope).toBe('tab')
    expect(tab.getAttribute('aria-checked')).toBe('true')
  } finally {
    scopeApp.unmount()
  }
})

describe('实际界面字体设置与所属确认', () => {
  it('取消和重复打开不清除缓存、不改字体，重复请求只保留一次确认', async () => {
    begin();const operation = state.pendingClear;begin();expect(open()).toBe(true);expect(state.pendingClear).toBe(operation);expect(clear).not.toHaveBeenCalled()
    await cancel();expect(clear).not.toHaveBeenCalled();expect(props.config.interfaceFont).toBe('inter')
  })
  it('确认清除当前字体只执行一次，成功回到系统字体并反馈', async () => {
    begin();await accept();await accept();expect(clear).toHaveBeenCalledTimes(1)
    expect(clear).toHaveBeenCalledWith('inter');expect(props.config.interfaceFont).toBe('system')
    expect(feedback).toHaveBeenCalledTimes(1);expect(state.clearingFont).toBe(null);expect(open()).toBe(false)
  })
  it('清除另一个已下载字体保留当前方案，失败反馈后可以重试', async () => {
    clear.mockRejectedValueOnce(new Error('cache denied'));begin('noto-serif-sc');await accept()
    expect(props.config.interfaceFont).toBe('inter');expect(feedback.mock.calls[0][0].type).toBe('error')
    begin('noto-serif-sc');await accept();expect(feedback.mock.calls.at(-1)?.[0].type).toBe('success')
    expect(props.config.interfaceFont).toBe('inter')
  })
  it('确认期间缓存或下载状态改变时重验清除资格', async () => {
    begin();status.value = {font: 'inter', status: 'loading'};await accept()
    expect(clear).not.toHaveBeenCalled();expect(props.config.interfaceFont).toBe('inter')
  })
  it('新确认框的旧按钮句柄不能确认或取消后来打开的另一个字体', async () => {
    // 这是新增所属确认框的回归约束，旧源码的服务 Promise 没有这些按钮句柄。
    begin();const old = state.fontClearActions;await cancel();begin('noto-serif-sc')
    old.cancel();await old.confirm();expect(open()).toBe(true);expect(clear).not.toHaveBeenCalled()
    await state.fontClearActions.confirm();expect(clear).toHaveBeenCalledWith('noto-serif-sc')
    expect(props.config.interfaceFont).toBe('inter')
  })
  it.each(['hidden', 'config', 'font', 'panel', 'cached', 'unmount'])('%s 后关闭确认，迟到确认无效；可见的新配置允许新确认', async reason => {
    begin();mutate(reason);await settle()
    // 旧版本的服务确认仍由自身 promise 收到迟到同意；新版本的所属确认已关闭。
    await accept();expect(clear).not.toHaveBeenCalled();expect(open()).toBe(false)
    expect(props.config.interfaceFont).toBe(reason === 'font' ? 'roboto' : 'inter')
    begin();expect(open()).toBe(reason === 'config' || reason === 'font')
    if (open()) await cancel()
  })
  it.each(['hidden', 'config', 'font', 'cached', 'unmount'])('已确认清除的成功在 %s 后不再写配置或显示反馈', async reason => {
    const pending = deferred();clear.mockReturnValueOnce(pending.promise);begin();const job = accept()
    await settle();expect(clear).toHaveBeenCalledOnce();mutate(reason);await settle();pending.resolve();await job
    expect(feedback).not.toHaveBeenCalled();expect(props.config.interfaceFont).toBe(reason === 'font' ? 'roboto' : 'inter')
    expect(state.clearingFont).toBe(null)
  })
  it.each(['hidden', 'config', 'font', 'cached', 'unmount'])('已确认清除的失败在 %s 后不再显示旧反馈', async reason => {
    const pending = deferred();clear.mockReturnValueOnce(pending.promise);begin();const job = accept()
    await settle();mutate(reason);await settle();pending.reject(new Error('late failure'));await job
    expect(feedback).not.toHaveBeenCalled();expect(state.clearingFont).toBe(null)
  })
  it('隐藏期间不选择、重试或排队清除，激活后允许新的操作', async () => {
    props.active = false;await settle();state.selectInterfaceFont('roboto');status.value = {font: 'inter', status: 'error'}
    state.selectInterfaceFont('inter');begin();expect(retry).not.toHaveBeenCalled();expect(open()).toBe(false)
    expect(props.config.interfaceFont).toBe('inter');props.active = true;await settle();state.selectInterfaceFont('inter')
    expect(retry).toHaveBeenCalledOnce();state.selectInterfaceFont('roboto');expect(props.config.interfaceFont).toBe('roboto')
    expect(refresh).toHaveBeenCalledTimes(2)
  })
  it('字体清除容量保留共享中文，系统与无独占资源的方案不提供清除', () => {
    expect(state.canClearFont('system')).toBe(false);expect(state.canClearFont('noto-sans-sc')).toBe(false)
    expect(state.canClearFont('inter')).toBe(true);expect(state.clearFontSize('system')).toBe('0 B')
    expect(state.clearFontSize('inter')).toMatch(/(KB|MB)$/)
  })
  it('布局修改只在所属界面生效；合法顺序和显隐仍按注册表归一化', async () => {
    props.active = false;await settle();const previous = JSON.stringify(props.config)
    state.setPopupModuleOrder(['footer']);state.setPopupModuleVisibility('quickFeatures', false)
    state.setPopupQuickFeatureOrder(['image']);state.setPopupQuickFeatureVisibility('image', false)
    expect(JSON.stringify(props.config)).toBe(previous)
    props.active = true;props.activePanel = 'layout';await settle();state.setPopupModuleOrder(['footer', 'footer', 'unknown'])
    state.setPopupModuleVisibility('quickFeatures', false);state.setPopupQuickFeatureOrder(['image', 'image', 'unknown'])
    state.setPopupQuickFeatureVisibility('image', false)
    expect(props.config.popupModuleOrder[0]).toBe('footer');expect(props.config.popupModuleOrder).toHaveLength(4)
    expect(props.config.interfaceVisibility.popupQuickFeatures).toBe(false);expect(props.config.popupQuickFeatureOrder).toHaveLength(5)
    expect(props.config.popupQuickFeatureVisibility.image).toBe(false)
  })
  it('布局键盘导航在隐藏时不抢焦点，激活后支持方向键和 Home/End', async () => {
    const focus = [vi.fn(), vi.fn()], preventDefault = vi.fn()
    const key = (value: string) => ({key: value, preventDefault,
      currentTarget: {querySelectorAll: () => focus.map(fn => ({focus: fn}))}} as unknown as KeyboardEvent)
    props.active = false;await settle();state.handleLayoutTabKeydown(key('End'))
    expect(preventDefault).not.toHaveBeenCalled();expect(focus[1]).not.toHaveBeenCalled()
    props.active = true;props.activePanel = 'layout';await settle()
    for (const value of ['End', 'Home', 'ArrowRight', 'ArrowLeft']) state.handleLayoutTabKeydown(key(value))
    expect(preventDefault).toHaveBeenCalledTimes(4);expect(focus[0]).toHaveBeenCalledTimes(2);expect(focus[1]).toHaveBeenCalledTimes(2)
    state.handleLayoutTabKeydown(key('Escape'));expect(preventDefault).toHaveBeenCalledTimes(4)
    expect(state.activeLayoutPanel).toBe('popupModule')
  })
  it('皮肤单选组支持四方向循环和 Home/End，并聚焦到新选中项', async () => {
    const options: {value: string}[] = state.groupedSkinOptions.flatMap((group: {options: {value: string}[]}) => group.options)
    const focus = options.map(() => vi.fn()), preventDefault = vi.fn()
    const key = (value: string) => ({key: value, preventDefault,
      currentTarget: {querySelectorAll: () => focus.map((fn, index) => ({dataset: {skin: options[index].value}, focus: fn}))}} as unknown as KeyboardEvent)
    expect(state.handleSkinKeydown).toBeTypeOf('function')
    state.handleSkinKeydown(key('ArrowRight'))
    expect(props.config.interfaceSkin).toBe(options[1].value);expect(focus[1]).toHaveBeenCalledOnce()
    state.handleSkinKeydown(key('ArrowDown'));expect(props.config.interfaceSkin).toBe(options[2].value)
    state.handleSkinKeydown(key('ArrowUp'));expect(props.config.interfaceSkin).toBe(options[1].value)
    state.handleSkinKeydown(key('Home'));expect(props.config.interfaceSkin).toBe(options[0].value)
    state.handleSkinKeydown(key('ArrowLeft'));expect(props.config.interfaceSkin).toBe(options.at(-1)!.value)
    state.handleSkinKeydown(key('ArrowRight'));expect(props.config.interfaceSkin).toBe(options[0].value)
    state.handleSkinKeydown(key('End'));expect(props.config.interfaceSkin).toBe(options.at(-1)!.value)
    state.handleSkinKeydown(key('Escape'));expect(preventDefault).toHaveBeenCalledTimes(7)
  })
  it('皮肤控件失活或离开所属分类时不改配置、不抢焦点，恢复后仍可选择', async () => {
    const focus = vi.fn(), preventDefault = vi.fn()
    const key = {key: 'End', preventDefault, currentTarget: {querySelectorAll: () => [{dataset: {skin: 'brutalist'}, focus}]}} as unknown as KeyboardEvent
    expect(state.selectInterfaceSkin).toBeTypeOf('function')
    props.active = false;await settle();state.selectInterfaceSkin('brutalist');state.handleSkinKeydown(key)
    expect(props.config.interfaceSkin).toBe('default');expect(focus).not.toHaveBeenCalled();expect(preventDefault).not.toHaveBeenCalled()
    props.active = true;props.activePanel = 'layout';await settle();state.selectInterfaceSkin('brutalist');state.handleSkinKeydown(key)
    expect(props.config.interfaceSkin).toBe('default')
    props.activePanel = 'skin';await settle();state.selectInterfaceSkin('brutalist');expect(props.config.interfaceSkin).toBe('brutalist')
    state.selectInterfaceSkin('unknown');expect(props.config.interfaceSkin).toBe('brutalist')
    visible.value = false;await settle();state.handleSkinKeydown(key);expect(focus).not.toHaveBeenCalled()
  })
  it('扩展和 userscript 的 Popup 布局均隐藏历史高亮入口，不写回非法 id 或改动阅读偏好', async () => {
    expect(state.popupQuickFeatureEditorItems.some((item: {id: string}) => item.id === 'highlight')).toBe(false)
    const saved = JSON.stringify(props.config)
    state.setPopupQuickFeatureVisibility('highlight', false); expect(JSON.stringify(props.config)).toBe(saved)
    capabilities.browser = 'userscript'; await settle()
    expect(state.popupQuickFeatureEditorItems.some((item: {id: string}) => item.id === 'highlight')).toBe(false)
    state.setPopupQuickFeatureVisibility('highlight', false)
    expect(JSON.stringify(props.config)).toBe(saved)
    capabilities.browser = 'chrome'; await settle()
    expect(state.popupQuickFeatureEditorItems.some((item: {id: string}) => item.id === 'highlight')).toBe(false)
  })
  it('所有皮肤样例与传入布局都不预览已移除的高亮或未知入口，保留传入对象', async () => {
    const component = PopupPreview as runtime.Component
    let preview: Record<string, any> = {}
    const inputs = runtime.reactive({skin: {value: 'default'}, quickFeatures: undefined as undefined | {id: string; label: string}[]})
    const previewApp = createTestRenderer().createApp({setup: () => () => runtime.h(component, {...inputs, ref: (vm: any) => {if (vm) preview = vm.$.setupState}})})
    previewApp.provide(runtime.ssrContextKey, {modules: new Set<string>()}); previewApp.config.warnHandler = () => {}
    try {
      previewApp.mount(mountPoint()); await settle()
      expect(preview.orderedQuickFeatures.some((item: {id: string}) => item.id === 'highlight')).toBe(false)
      capabilities.browser = 'userscript'; await settle()
      expect(preview.orderedQuickFeatures.some((item: {id: string}) => item.id === 'highlight')).toBe(false)
      inputs.quickFeatures = [{id: 'highlight', label: 'Saved extension preference'}, {id: 'selection', label: 'Selection'}, {id: 'future', label: 'Unknown'}]; await settle()
      expect(preview.orderedQuickFeatures.map((item: {id: string}) => item.id)).toEqual(['selection'])
      capabilities.browser = 'chrome'; await settle()
      expect(preview.orderedQuickFeatures.map((item: {id: string}) => item.id)).toEqual(['selection'])
      expect(inputs.quickFeatures.map(item => item.id)).toEqual(['highlight', 'selection', 'future'])
    } finally {previewApp.unmount()}
  })
  it('userscript 构建条件独立阻止高亮配置与预览，并移除专属图标数据', async () => {
    app.unmount();vi.stubEnv('BROWSER','userscript')
    const saved = JSON.stringify(props.config)
    const component = InterfaceSettings as runtime.Component
    app = createTestRenderer().createApp({setup: () => () => runtime.h(component, {...props, ref: (vm: any) => {if (vm) state = vm.$.setupState}})})
    configure(app);host=mountPoint();app.mount(host);await settle()
    expect(capabilities.browser).toBe('chrome')
    expect(state.popupQuickFeatureEditorItems.some((item: {id: string}) => item.id === 'highlight')).toBe(false)
    state.setPopupQuickFeatureVisibility('highlight', false); expect(JSON.stringify(props.config)).toBe(saved)
    const previewComponent = PopupPreview as runtime.Component
    let preview: Record<string, any> = {}
    const previewApp = createTestRenderer().createApp({setup: () => () => runtime.h(previewComponent,
      {skin: {value: 'default'}, ref: (vm: any) => {if (vm) preview = vm.$.setupState}})})
    previewApp.provide(runtime.ssrContextKey, {modules: new Set<string>()}); previewApp.config.warnHandler = () => {}
    try {
      previewApp.mount(mountPoint()); await settle()
      expect(preview.orderedQuickFeatures.some((item: {id: string}) => item.id === 'highlight')).toBe(false)
      expect(popupQuickFeatureIconPaths).not.toHaveProperty('highlight')
    } finally {previewApp.unmount()}
  })
  it.each(['missing', 'empty', 'embedded'] as const)('实际 Popup 预览图标 %s 时复用官方脚本资源或扩展回退', async kind => {
    const original = Object.getOwnPropertyDescriptor(globalThis, '__FLUENTREAD_ICON_DATA__')
    const officialIcon = `data:image/png;base64,${readFileSync(resolve(process.cwd(), 'public/icon/64.png')).toString('base64')}`
    try {
      if (kind === 'missing') delete globalThis.__FLUENTREAD_ICON_DATA__
      else Object.defineProperty(globalThis, '__FLUENTREAD_ICON_DATA__', {configurable: true, writable: true, value: kind === 'empty' ? '' : officialIcon})
      const component = PopupPreview as runtime.Component
      const previewApp = createTestRenderer().createApp({render: () => runtime.h(component, {skin: {value: 'default'}})})
      previewApp.config.warnHandler = () => {}
      const root = mountPoint();previewApp.mount(root);await settle()
      const logos = root.querySelectorAll('img.preview-logo')
      expect(logos).toHaveLength(1)
      expect(logos[0].getAttribute('src')).toBe(kind === 'embedded' ? officialIcon : '/icon/128.png')
      expect(logos[0].getAttribute('width')).toBe('32')
      expect(logos[0].getAttribute('height')).toBe('32')
      previewApp.unmount()
    } finally {
      if (original) Object.defineProperty(globalThis, '__FLUENTREAD_ICON_DATA__', original)
      else delete globalThis.__FLUENTREAD_ICON_DATA__
    }
  })
  it('全部 16 套皮肤完整保留原版官方图标，15 套工艺皮肤叠加专属趣味外缘装饰', async () => {
    const component = PopupPreview as runtime.Component
    for (const skin of interfaceSkinOptions) {
      const previewApp = createTestRenderer().createApp({render: () => runtime.h(component, {skin})})
      previewApp.config.warnHandler = () => {}
      const root = mountPoint()
      previewApp.mount(root)
      await settle()
      // 每一套皮肤都必须保留原版官方 <img> 图标不被替换
      expect(root.querySelector('img.preview-logo'), skin.value).not.toBeNull()
      if (skin.value === 'default') {
        expect(root.querySelector('svg.popup-brand-charm')).toBeNull()
      } else {
        const charm = root.querySelector('svg.popup-brand-charm')
        expect(charm, skin.value).not.toBeNull()
        expect(charm?.getAttribute('data-brand-charm')).toBe(skin.value)
      }
      previewApp.unmount()
    }
    const pairApp = createTestRenderer().createApp({
      render: () => runtime.h('div', [
        runtime.h(PopupBrandIcon as runtime.Component, {skin: 'liquid-glass', src: '/icon/128.png'}),
        runtime.h(PopupBrandIcon as runtime.Component, {skin: 'liquid-glass', src: '/icon/128.png'}),
      ]),
    })
    pairApp.config.warnHandler = () => {}
    const pairRoot = mountPoint()
    pairApp.mount(pairRoot)
    await settle()
    const gradIds = [...pairRoot.querySelectorAll('linearGradient')].map((el) => el.getAttribute('id'))
    expect(gradIds.length).toBe(2)
    expect(new Set(gradIds).size).toBe(2)
    pairApp.unmount()
  })
  it('Safari 下 PopupPreview 隐藏顶部赞助按钮并保留设置按钮，Chrome/Firefox 保持显示', async () => {
    const component = PopupPreview as runtime.Component
    const previewApp = createTestRenderer().createApp({render: () => runtime.h(component, {skin: interfaceSkinOptions[0]})})
    previewApp.config.warnHandler = () => {}
    const root = mountPoint()
    try {
      capabilities.browser = 'chrome'
      previewApp.mount(root)
      await settle()
      expect(root.querySelector('.preview-donation')).not.toBeNull()
      expect(root.querySelector('.preview-settings')).not.toBeNull()

      capabilities.browser = 'safari'
      await settle()
      expect(root.querySelector('.preview-donation')).toBeNull()
      expect(root.querySelector('.preview-settings')).not.toBeNull()

      capabilities.browser = 'firefox'
      await settle()
      expect(root.querySelector('.preview-donation')).not.toBeNull()
    } finally {
      previewApp.unmount()
    }
  })
})

async function dispatchUi(node: Element, type: string, values: Record<string, unknown> = {}) {
  const event = new win.Event(type, {bubbles: true, cancelable: true});Object.assign(event, values);
  node.dispatchEvent(event);await settle();return event;
}
it('selects a skin and font, retries a failed download, and confirms or cancels cache removal through rendered controls', async () => {
  props.activePanel = 'skin';await settle();
  const skin = host.querySelector('[data-skin="brutalist"]')!;await dispatchUi(skin, 'click');expect(props.config.interfaceSkin).toBe('brutalist');expect(skin.getAttribute('aria-checked')).toBe('true');
  expect(document.documentElement.dataset.interfaceSkin).toBeUndefined();
  await dispatchUi(skin, 'keydown', {key: 'Home'});expect(props.config.interfaceSkin).toBe('default');
  props.activePanel = 'font';await settle();
  await dispatchUi(host.querySelector('[data-font="roboto"] input')!, 'change');expect(props.config.interfaceFont).toBe('roboto');
  status.value = {font: 'roboto', status: 'error'};await settle();await dispatchUi(host.querySelector('[data-font="roboto"] .is-error button')!, 'click');expect(retry).toHaveBeenCalledOnce();
  status.value = {font: 'system', status: 'system'};await settle();
  await dispatchUi(host.querySelector('[data-font="inter"] .interface-font-clear')!, 'click');expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  await dispatchUi([...host.querySelectorAll('[role="dialog"] button')].find(button=>button.textContent==='settings.interface.font.clearConfirmCancel')!, 'click');expect(host.querySelector('[role="dialog"]')).toBeNull();expect(clear).not.toHaveBeenCalled();
  await dispatchUi(host.querySelector('[data-font="inter"] .interface-font-clear')!, 'click');await dispatchUi(host.querySelector('[role="dialog"] button[type="primary"]')!, 'click');
  expect(clear).toHaveBeenCalledWith('inter');expect(props.config.interfaceFont).toBe('roboto');expect(host.querySelector('[role="dialog"]')).toBeNull();
});
it('reorders and hides actual layout cards, then restores their order and keyboard focus without mutating hidden feature slots', async () => {
  props.activePanel = 'layout';await settle();
  Object.defineProperty(document, 'hasFocus', {configurable: true, value: () => true});
  const focus = vi.spyOn(win.HTMLElement.prototype, 'focus').mockImplementation(() => {});
  const moduleCard = (id: string) => host.querySelector(`[data-popup-layout-module="${id}"]`)!;
  await dispatchUi(moduleCard('translation').querySelector('.popup-layout-handle')!, 'keydown', {key: 'ArrowDown'});
  expect(props.config.popupModuleOrder.slice(0, 2)).toEqual(['siteRule', 'translation']);
  await dispatchUi(moduleCard('siteRule').querySelector('.popup-layout-hide')!, 'click', {detail: 0});
  expect(props.config.interfaceVisibility.popupSiteRule).toBe(false);expect(moduleCard('siteRule')).toBeNull();expect(focus).toHaveBeenCalledWith({preventScroll: true});
  const modules = host.querySelector('.popup-layout-editor--popupModule')!;
  await dispatchUi(modules.querySelector('.popup-layout-add')!, 'click', {detail: 0});expect(props.config.interfaceVisibility.popupSiteRule).toBe(true);
  await dispatchUi(modules.querySelector('.popup-layout-toolbar button')!, 'click');expect(props.config.popupModuleOrder).toEqual(['translation', 'siteRule', 'quickFeatures', 'footer']);
  await dispatchUi(host.querySelector('#popup-layout-features-tab')!, 'click');expect(host.querySelector('#popup-layout-features-tab')?.getAttribute('aria-selected')).toBe('true');
  const feature = host.querySelector('[data-popup-quick-feature-layout="hover"] .popup-layout-handle')!;
  await dispatchUi(feature, 'keydown', {key: 'ArrowRight'});expect(props.config.popupQuickFeatureOrder.slice(0, 3)).toEqual(['selection', 'hover', 'appearance']);
  await dispatchUi(feature, 'keydown', {key: 'ArrowLeft'});expect(props.config.popupQuickFeatureOrder[0]).toBe('hover');
  await dispatchUi(moduleCard('quickFeatures').querySelector('.popup-layout-hide')!, 'click', {detail: 1});expect(host.querySelector('.popup-layout-section-hidden')).not.toBeNull();
  await dispatchUi(host.querySelector('.popup-layout-section-hidden button')!, 'click');expect(props.config.interfaceVisibility.popupQuickFeatures).toBe(true);
  expect(modules.querySelector('.popup-layout-announcement')?.textContent).toContain('settings.interface.popupLayout');
  // Granular inline tool visibility switches (Issue #1672)
  const highlightToggle = host.querySelector<HTMLButtonElement>('[data-popup-inline-tool-setting="highlight"] button[role="switch"]')!;
  await dispatchUi(highlightToggle, 'click');
  expect(props.config.popupInlineToolVisibility.highlight).toBe(false);
  expect(highlightToggle.getAttribute('aria-checked')).toBe('false');
  await dispatchUi(host.querySelector('[data-popup-inline-tool-setting="pageFont"] button[role="switch"]')!, 'click');
  await dispatchUi(host.querySelector('[data-popup-inline-tool-setting="displayMode"] button[role="switch"]')!, 'click');
  expect(props.config.popupInlineToolVisibility).toEqual({highlight: false, pageFont: false, displayMode: false});
});
it('PopupPreview mirrors inline tool visibility and omits .preview-meta when siteRule and all inline tools are hidden', async () => {
  const previewComponent = PopupPreview as runtime.Component;
  const renderer = createTestRenderer();
  const visibility = runtime.reactive({highlight: true, pageFont: true, displayMode: true});
  const modules = runtime.ref([{id: 'translation', label: '翻译控制'}]);
  const previewHost = mountPoint();
  const previewApp = renderer.createApp({
    setup: () => () => runtime.h(previewComponent, {
      skin: {value: 'default', label: '默认经典', kind: 'default', toneMode: 'light', popupWidth: 320, popupHeight: 'content'},
      modules: modules.value,
      inlineToolVisibility: visibility,
    }),
  });
  previewApp.mount(previewHost);
  await settle();
  expect(previewHost.querySelector('[data-preview-inline-tool="highlight"]')).not.toBeNull();
  expect(previewHost.querySelector('[data-preview-inline-tool="pageFont"]')).not.toBeNull();
  expect(previewHost.querySelector('[data-preview-inline-tool="displayMode"]')).not.toBeNull();
  visibility.highlight = false;
  await settle();
  expect(previewHost.querySelector('[data-preview-inline-tool="highlight"]')).toBeNull();
  expect(previewHost.querySelector('.preview-meta')).not.toBeNull();
  visibility.pageFont = false;
  visibility.displayMode = false;
  await settle();
  expect(previewHost.querySelector('.preview-meta')).toBeNull();
  previewApp.unmount();
});
it('drags actual module and feature cards using their geometry and rejects dragging a card action', async () => {
  props.activePanel = 'layout';await settle();
  win.getComputedStyle = () => ({gridTemplateColumns: '100px 100px'});
  const transfer = {setData: vi.fn(), effectAllowed: '', dropEffect: ''};
  const geometry = {left: 0, top: 0, width: 100, height: 40, right: 100, bottom: 40};
  const modules = host.querySelector('.popup-layout-editor--popupModule')!;
  const first = modules.querySelector('[data-popup-layout-module="translation"]')!, last = modules.querySelector('[data-popup-layout-module="footer"]')!;
  Object.defineProperty(last, 'getBoundingClientRect', {value: () => geometry});
  await dispatchUi(first, 'dragstart', {dataTransfer: transfer});expect(transfer.setData).toHaveBeenCalledWith('text/plain', 'translation');
  await dispatchUi(last, 'dragover', {dataTransfer: transfer, clientY: 30});expect(last.classList.contains('drop-after')).toBe(true);
  await dispatchUi(last, 'dragleave', {relatedTarget: last.firstChild});expect(last.classList.contains('drop-after')).toBe(true);
  await dispatchUi(last, 'dragleave', {relatedTarget: null});expect(last.classList.contains('drop-after')).toBe(false);
  await dispatchUi(last, 'drop', {dataTransfer: transfer, clientY: 30});expect(props.config.popupModuleOrder.at(-1)).toBe('translation');expect(modules.querySelector('.dragging')).toBeNull();
  await dispatchUi(last.querySelector('.popup-layout-hide')!, 'dragstart', {dataTransfer: transfer});expect(modules.querySelector('.dragging')).toBeNull();
  await dispatchUi(host.querySelector('#popup-layout-features-tab')!, 'click');
  const features = host.querySelector('.popup-layout-editor--quickFeature')!, source = features.querySelector('[data-popup-quick-feature-layout="hover"]')!, target = features.querySelector('[data-popup-quick-feature-layout="image"]')!;
  Object.defineProperty(target, 'getBoundingClientRect', {value: () => geometry});
  await dispatchUi(source, 'dragstart', {dataTransfer: transfer});await dispatchUi(target, 'dragover', {dataTransfer: transfer, clientX: 80});await dispatchUi(target, 'drop', {dataTransfer: transfer, clientX: 80});
  expect(props.config.popupQuickFeatureOrder).toEqual(['selection', 'image', 'appearance', 'hover', 'document']);
  await dispatchUi(source, 'dragstart', {dataTransfer: transfer});await dispatchUi(features, 'keydown', {key: 'Escape'});expect(features.querySelector('.dragging')).toBeNull();
  await dispatchUi(source, 'dragend');expect(features.querySelector('.dragging')).toBeNull();
});

it('suppresses skin hover preview churn during scrolling and keeps card preview style objects memoized across hover updates', async () => {
  vi.useFakeTimers()
  try {
    props.activePanel = 'skin'
    await settle()
    const initialMeta = state.cardPreviewMeta
    const initialLiquidGlassVars = initialMeta['liquid-glass'].vars
    const gallery = host.querySelector('.skin-gallery')!
    const liquidGlass = host.querySelector('[data-skin="liquid-glass"]')!

    // 滚动触发期间忽略鼠标经过卡片引起的悬停预览，避免滚动卡顿与重绘抖动。
    await dispatchUi(gallery, 'wheel')
    await dispatchUi(liquidGlass, 'pointerenter', {pointerType: 'mouse'})
    vi.advanceTimersByTime(100)
    await settle()
    expect(state.hoveredSkinId).toBeNull()
    expect(state.cardPreviewMeta['liquid-glass'].vars).toBe(initialLiquidGlassVars)

    // 滚动冷却结束后正常悬停在短暂意图延迟后触发预览，且卡片样式对象引用保持不变。
    vi.advanceTimersByTime(100)
    await dispatchUi(liquidGlass, 'pointerenter', {pointerType: 'mouse'})
    expect(state.hoveredSkinId).toBeNull()
    vi.advanceTimersByTime(50)
    await settle()
    expect(state.hoveredSkinId).toBe('liquid-glass')
    expect(state.cardPreviewMeta['liquid-glass'].vars).toBe(initialLiquidGlassVars)

    // 离开卡片后在离开延迟后恢复默认预览。
    await dispatchUi(liquidGlass, 'pointerleave')
    vi.advanceTimersByTime(90)
    await settle()
    expect(state.hoveredSkinId).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('moves layout cards through visible arrow controls and returns to the module tab, then closes font confirmation through dialog chrome',async()=>{
  props.activePanel='layout';await settle();
  const card=()=>host.querySelector('[data-popup-layout-module="translation"]')!;
  const arrows=()=>card().querySelectorAll<HTMLButtonElement>('.popup-layout-move-buttons button');
  expect(arrows()[0].disabled).toBe(true);await dispatchUi(arrows()[1],'click');expect(props.config.popupModuleOrder.slice(0,2)).toEqual(['siteRule','translation']);
  await dispatchUi(arrows()[0],'click');expect(props.config.popupModuleOrder[0]).toBe('translation');
  await dispatchUi(host.querySelector('#popup-layout-features-tab')!,'click');await dispatchUi(host.querySelector('#popup-layout-modules-tab')!,'click');
  expect(host.querySelector('#popup-layout-modules-tab')?.getAttribute('aria-selected')).toBe('true');
  props.activePanel='font';await settle();await dispatchUi(host.querySelector('[data-font="inter"] .interface-font-clear')!,'click');
  await dispatchUi(host.querySelector('[data-dialog-dismiss]')!,'click');expect(host.querySelector('[role="dialog"]')).toBeNull();expect(clear).not.toHaveBeenCalled();
  await dispatchUi(host.querySelector('[data-font="inter"] .interface-font-clear')!,'click');await dispatchUi(host.querySelector('[role="dialog"] button[type="primary"]')!,'click');expect(clear).toHaveBeenCalledOnce();
});

it('皮肤切换方式支持固定、每日随机与每次随机交互、换一款预览、键盘导航与一键复位', async () => {
  props.activePanel = 'skin'
  await settle()

  const modeBtn = (mode: string) => host.querySelector<HTMLButtonElement>(`[data-skin-mode="${mode}"]`)!
  const modeGroup = host.querySelector<HTMLElement>('.skin-mode-segmented')!

  // 初始为固定皮肤，默认皮肤不显示复位按钮
  expect(modeBtn('fixed').getAttribute('aria-checked')).toBe('true')
  expect(host.querySelector('[data-skin-reset]')).toBeNull()
  expect(host.querySelector('[data-skin-mode-hint]')).toBeNull()

  // 切换到每日随机：无卡片 aria-checked="true"，高亮当日随机卡，显示复位与提示
  await dispatchUi(modeBtn('random-daily'), 'click')
  expect(props.config.interfaceSkinMode).toBe('random-daily')
  expect(modeBtn('random-daily').getAttribute('aria-checked')).toBe('true')
  expect(host.querySelector('[data-skin-mode-hint="random-daily"]')).not.toBeNull()
  expect(host.querySelector('[data-skin-reset]')).not.toBeNull()
  expect(host.querySelectorAll('.interface-skin-option[aria-checked="true"]')).toHaveLength(0)
  expect(host.querySelectorAll('.interface-skin-option.is-random-current')).toHaveLength(1)

  // 切换到每次随机：显示提示与换一款预览按钮；点击换一款预览只切预览不污染 config.interfaceSkin，并播报 aria-live 公告
  const savedFixedSkin = props.config.interfaceSkin
  await dispatchUi(modeBtn('random-each'), 'click')
  expect(props.config.interfaceSkinMode).toBe('random-each')
  expect(host.querySelector('[data-skin-mode-hint="random-each"]')).not.toBeNull()
  const beforeReroll = state.resolvedActiveSkinId
  await dispatchUi(host.querySelector('[data-skin-reroll]')!, 'click')
  expect(state.resolvedActiveSkinId).not.toBe(beforeReroll)
  expect(props.config.interfaceSkin).toBe(savedFixedSkin)
  const rerolledLabel = interfaceSkinOptions.find(item => item.value === state.resolvedActiveSkinId)!.label
  expect(state.skinAnnouncement).toBe(`settings.interface.skinStudio.previewing: ${rerolledLabel}`)
  expect(host.querySelector('[aria-live="polite"]')?.textContent).toContain(rerolledLabel)

  // 随机模式下在皮肤卡片组使用方向键/Home/End 仅移动焦点实时预览，不退出随机模式也不改写固定皮肤；点击/Enter 才提交固定选择
  const focusSpy = vi.spyOn(win.HTMLElement.prototype, 'focus').mockImplementation(() => {})
  const skinCards = [...host.querySelectorAll<HTMLButtonElement>('.interface-skin-option')]
  await dispatchUi(skinCards[0], 'keydown', {key: 'ArrowRight'})
  expect(props.config.interfaceSkinMode).toBe('random-each')
  expect(props.config.interfaceSkin).toBe(savedFixedSkin)
  expect(state.focusedSkinId).toBe(skinCards[1].dataset.skin)
  expect(focusSpy).toHaveBeenCalled()
  await dispatchUi(skinCards[1], 'keydown', {key: 'End'})
  expect(props.config.interfaceSkinMode).toBe('random-each')
  expect(state.focusedSkinId).toBe(skinCards.at(-1)!.dataset.skin)
  await dispatchUi(skinCards[1], 'keydown', {key: 'Home'})
  expect(props.config.interfaceSkinMode).toBe('random-each')
  expect(state.focusedSkinId).toBe(skinCards[0].dataset.skin)

  // 键盘方向键与 Home/End 在分段控件上切换模式
  focusSpy.mockClear()
  await dispatchUi(modeGroup, 'keydown', {key: 'ArrowRight'})
  expect(props.config.interfaceSkinMode).toBe('fixed')
  await dispatchUi(modeGroup, 'keydown', {key: 'End'})
  expect(props.config.interfaceSkinMode).toBe('random-each')
  await dispatchUi(modeGroup, 'keydown', {key: 'ArrowLeft'})
  expect(props.config.interfaceSkinMode).toBe('random-daily')
  await dispatchUi(modeGroup, 'keydown', {key: 'Home'})
  expect(props.config.interfaceSkinMode).toBe('fixed')
  await dispatchUi(modeGroup, 'keydown', {key: 'Escape'})
  expect(props.config.interfaceSkinMode).toBe('fixed')
  expect(focusSpy).toHaveBeenCalled()

  // 在随机模式下点击具体皮肤卡：选中该皮肤并自动回到固定模式
  await dispatchUi(modeBtn('random-daily'), 'click')
  await dispatchUi(host.querySelector('[data-skin="cyber"]')!, 'click')
  expect(props.config.interfaceSkin).toBe('cyber')
  expect(props.config.interfaceSkinMode).toBe('fixed')
  expect(host.querySelector('[data-skin="cyber"]')?.getAttribute('aria-checked')).toBe('true')

  // 随机模式下点击复位按钮同时恢复默认皮肤与固定模式
  await dispatchUi(modeBtn('random-each'), 'click')
  await dispatchUi(host.querySelector('[data-skin-reset]')!, 'click')
  expect(props.config.interfaceSkin).toBe('default')
  expect(props.config.interfaceSkinMode).toBe('fixed')
  expect(host.querySelector('[data-skin-reset]')).toBeNull()

  // 失活状态忽略模式切换与重抽
  props.active = false
  await settle()
  state.selectInterfaceSkinMode('random-each')
  state.rerollEachPreviewSkin()
  expect(props.config.interfaceSkinMode).toBe('fixed')
})

it('每日随机皮肤在设置页跨午夜保持打开时随 window focus 与 document visibilitychange 自动刷新并在卸载时移除监听', async () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(new Date(2026, 10, 30, 23, 59, 0))
    const winListeners = new Map<string, Set<EventListener>>()
    const winWithEvents = {
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set())
        winListeners.get(type)!.add(fn)
      }),
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        winListeners.get(type)?.delete(fn)
      }),
      dispatchEvent: (event: Event) => {
        for (const fn of winListeners.get(event.type) ?? []) fn(event)
        return true
      },
    }
    vi.stubGlobal('window', winWithEvents)
    const winRemove = winWithEvents.removeEventListener
    const docRemove = vi.spyOn(document, 'removeEventListener')
    app.unmount()
    const renderer = createTestRenderer()
    const freshProps = runtime.reactive({
      active: true,
      activePanel: 'skin',
      config: {
        ...props.config,
        interfaceSkinMode: 'random-daily',
      },
    })
    let freshState: Record<string, any> = {}
    app = renderer.createApp({
      setup: () => () => runtime.h(InterfaceSettings as runtime.Component, {
        ...freshProps,
        ref: (vm: any) => { if (vm) freshState = vm.$.setupState },
      }),
    })
    configure(app)
    host = mountPoint()
    app.mount(host)
    await settle()

    const day1Skin = freshState.dailyRandomSkinId
    expect(freshState.currentDateKey).toBe('2026-11-30')

    // 跨过午夜到次日，触发 window focus 刷新日期键与每日皮肤
    vi.setSystemTime(new Date(2026, 11, 1, 0, 5, 0))
    winWithEvents.dispatchEvent(new Event('focus'))
    await settle()
    expect(freshState.currentDateKey).toBe('2026-12-01')
    expect(freshState.dailyRandomSkinId).not.toBe(day1Skin)
    const day2Skin = freshState.dailyRandomSkinId

    // 再跨一天，visibilityState='hidden' 不刷新，切回 'visible' 后刷新
    vi.setSystemTime(new Date(2026, 11, 2, 0, 5, 0))
    Object.defineProperty(document, 'visibilityState', {configurable: true, value: 'hidden'})
    document.dispatchEvent(new win.Event('visibilitychange'))
    await settle()
    expect(freshState.currentDateKey).toBe('2026-12-01')

    Object.defineProperty(document, 'visibilityState', {configurable: true, value: 'visible'})
    document.dispatchEvent(new win.Event('visibilitychange'))
    await settle()
    expect(freshState.currentDateKey).toBe('2026-12-02')
    expect(freshState.dailyRandomSkinId).not.toBe(day2Skin)

    // 卸载时清理两个监听器
    app.unmount()
    expect(winRemove).toHaveBeenCalledWith('focus', expect.any(Function))
    expect(docRemove).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
  } finally {
    vi.useRealTimers()
  }
})

it('InterfaceSkinPreview 在非悬停时优先显示自定义随机状态标签，悬停时显示预览中', async () => {
  const {default: ActualPreview} = await vi.importActual<{default: runtime.Component}>('@/src/features/settings/ui/components/InterfaceSkinPreview.vue')
  const previewProps = runtime.reactive({
    skin: interfaceSkinOptions[0],
    previewLabel: 'Preview',
    previewing: false,
    statusLabel: '今日随机',
  })
  const previewRoot = mountPoint()
  const previewApp = createTestRenderer().createApp({render: () => runtime.h(ActualPreview, previewProps)})
  previewApp.config.warnHandler = () => {}
  previewApp.mount(previewRoot)
  await settle()
  try {
    expect(previewRoot.querySelector('.skin-stage-status')?.textContent).toContain('今日随机')
    expect(previewRoot.querySelector('.skin-stage-chip.is-mono')?.textContent).toBe('320px')
    uiLanguageRef = runtime.ref('en-US')
    const widenedRoot = mountPoint()
    const widenedApp = createTestRenderer().createApp({render: () => runtime.h(ActualPreview, previewProps)})
    widenedApp.config.warnHandler = () => {}
    widenedApp.mount(widenedRoot)
    await settle()
    expect(widenedRoot.querySelector('.skin-stage-chip.is-mono')?.textContent).toBe('380px')
    uiLanguageRef.value = 'zh-CN'
    await settle()
    expect(widenedRoot.querySelector('.skin-stage-chip.is-mono')?.textContent).toBe('320px')
    widenedApp.unmount()
    uiLanguageRef = undefined
    previewProps.previewing = true
    await settle()
    expect(previewRoot.querySelector('.skin-stage-status')?.textContent).toContain('settings.interface.skinStudio.previewing')
    previewProps.previewing = false
    previewProps.statusLabel = ''
    await settle()
    expect(previewRoot.querySelector('.skin-stage-status')?.textContent).toContain('settings.interface.skinStudio.applied')
  } finally {
    previewApp.unmount()
  }
})

it('Thunderbird 环境下菜单栏布局设置隐藏 siteRule、image 与 document，并保持默认顺序状态正确', async () => {
  capabilities.browser = 'thunderbird'
  props.activePanel = 'layout'
  await settle()

  const modules = host.querySelector('.popup-layout-editor--popupModule')!
  expect([...modules.querySelectorAll('[data-popup-layout-module]')].map((el) => el.getAttribute('data-popup-layout-module')))
    .toEqual(['translation', 'quickFeatures', 'footer'])
  expect(modules.querySelector('[data-popup-layout-module="siteRule"]')).toBeNull()
  expect(modules.querySelector<HTMLButtonElement>('.popup-layout-toolbar button')?.disabled).toBe(true)

  // 调整模块顺序后可恢复默认顺序，且不会在编辑器中暴露 siteRule。
  await dispatchUi(modules.querySelector('[data-popup-layout-module="translation"] .popup-layout-handle')!, 'keydown', {key: 'ArrowDown'})
  expect(modules.querySelector<HTMLButtonElement>('.popup-layout-toolbar button')?.disabled).toBe(false)
  await dispatchUi(modules.querySelector('.popup-layout-toolbar button')!, 'click')
  expect(modules.querySelector<HTMLButtonElement>('.popup-layout-toolbar button')?.disabled).toBe(true)
  expect([...modules.querySelectorAll('[data-popup-layout-module]')].map((el) => el.getAttribute('data-popup-layout-module')))
    .toEqual(['translation', 'quickFeatures', 'footer'])

  await dispatchUi(host.querySelector('#popup-layout-features-tab')!, 'click')
  const features = host.querySelector('.popup-layout-editor--quickFeature')!
  expect([...features.querySelectorAll('[data-popup-quick-feature-layout]')].map((el) => el.getAttribute('data-popup-quick-feature-layout')))
    .toEqual(['hover', 'selection'])
  expect(features.querySelector('[data-popup-quick-feature-layout="image"]')).toBeNull()
  expect(features.querySelector('[data-popup-quick-feature-layout="document"]')).toBeNull()
  expect(features.textContent).not.toContain('settings.interface.popupQuickFeatures.modules.image.label')
  expect(features.textContent).not.toContain('settings.interface.popupQuickFeatures.modules.document.label')
  expect(features.textContent).toContain('settings.interface.popupQuickFeatures.modules.appearance.label')
  expect(features.querySelector<HTMLButtonElement>('.popup-layout-toolbar button')?.disabled).toBe(true)
})
