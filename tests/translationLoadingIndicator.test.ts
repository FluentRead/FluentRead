import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {describe, expect, it} from 'vitest'
import {parseHTML} from 'linkedom'
import {
  createTranslationLoadingIndicator,
  shouldAnimateTranslationLoading,
} from '@/src/ui/translationLoadingIndicator'
import {
  applyTranslationLoadingStyleChoice,
  getTranslationLoadingStyleChoice,
  isConcreteTranslationLoadingStyle,
  isRandomTranslationLoadingStyle,
  normalizeTranslationLoadingStyle,
  pickDailyTranslationLoadingStyle,
  pickRandomTranslationLoadingStyle,
  resolveTranslationLoadingStyle,
  translationLoadingRandomStyleOptions,
  translationLoadingStyleChoices,
  translationLoadingStyleOptions,
  type TranslationLoadingStyle,
} from '@/src/core/config/translationLoadingStyle'
import {translationLoadingStylesChineseMessages, translationLoadingStylesMessages} from '@/src/core/i18n/messages/translationLoadingStyles'

type FakeShadowRoot = {
  adoptedStyleSheets: unknown
  appended: Node[]
  append: (...nodes: Node[]) => void
}

type FakeStylesheet = {
  replaceSync?: (text: string) => void
}

interface StylesheetRuntimeOptions {
  sheetConstructor?: new () => FakeStylesheet
  adoptedStyleSheets?: unknown
  adoptThrows?: boolean
}

function installStylesheetRuntime(document: Document, options: StylesheetRuntimeOptions = {}) {
  const view = document.defaultView as unknown as {
    CSSStyleSheet?: new () => FakeStylesheet
    Element: {prototype: {attachShadow: (init: ShadowRootInit) => ShadowRoot}}
  }
  const originalConstructor = view.CSSStyleSheet
  const originalAttachShadow = view.Element.prototype.attachShadow
  const roots: FakeShadowRoot[] = []
  const Constructor = options.sheetConstructor
  if (Constructor) {
    Object.defineProperty(view, 'CSSStyleSheet', {configurable: true, value: Constructor})
  }
  view.Element.prototype.attachShadow = function attachShadow() {
    const root = {
      adoptedStyleSheets: options.adoptedStyleSheets === undefined ? [] : options.adoptedStyleSheets,
      appended: [] as Node[],
      append(...nodes: Node[]) {
        this.appended.push(...nodes)
      },
    } as FakeShadowRoot
    if (options.adoptThrows) {
      Object.defineProperty(root, 'adoptedStyleSheets', {
        configurable: true,
        get() { throw new Error('adopt failed') },
      })
    }
    roots.push(root)
    return root as unknown as ShadowRoot
  }
  return {
    roots,
    restore() {
      view.Element.prototype.attachShadow = originalAttachShadow
      if (originalConstructor) Object.defineProperty(view, 'CSSStyleSheet', {configurable: true, value: originalConstructor})
      else delete view.CSSStyleSheet
    },
  }
}

describe('段落翻译加载指示器', () => {
  it('末尾的“无”兼容旧关闭状态，保留静态样式且任意预设与随机模式都能重新启用动画', () => {
    expect(translationLoadingStyleChoices.at(-1)?.value).toBe('none')
    expect(translationLoadingStyleChoices.slice(0, 2).map(item => item.value)).toEqual(['daily-random', 'each-random'])
    expect(normalizeTranslationLoadingStyle('unknown')).toBe('ring')
    expect(normalizeTranslationLoadingStyle('daily-random')).toBe('daily-random')
    expect(normalizeTranslationLoadingStyle('each-random')).toBe('each-random')
    expect(isConcreteTranslationLoadingStyle('ring')).toBe(true)
    expect(isConcreteTranslationLoadingStyle('daily-random')).toBe(false)
    expect(isRandomTranslationLoadingStyle('daily-random')).toBe(true)
    expect(isRandomTranslationLoadingStyle('each-random')).toBe(true)
    expect(isRandomTranslationLoadingStyle('ring')).toBe(false)
    const config: {animations: boolean; translationLoadingStyle: TranslationLoadingStyle} = {animations: false, translationLoadingStyle: 'orbit'}
    expect(getTranslationLoadingStyleChoice(config)).toBe('none')
    applyTranslationLoadingStyleChoice(config, 'none')
    expect(config.translationLoadingStyle).toBe('orbit')
    for (const option of [...translationLoadingRandomStyleOptions, ...translationLoadingStyleOptions]) {
      applyTranslationLoadingStyleChoice(config, option.value)
      expect(config.animations).toBe(true)
      expect(getTranslationLoadingStyleChoice(config)).toBe(option.value)
      applyTranslationLoadingStyleChoice(config, 'none')
      expect(config.animations).toBe(false)
      expect(config.translationLoadingStyle).toBe(option.value)
      expect(getTranslationLoadingStyleChoice(config)).toBe('none')
    }
  })

  it('每日随机按本地自然日确定性轮换全套具象样式，每次随机避开连续重复并处理异常随机源', () => {
    const morning = pickDailyTranslationLoadingStyle(new Date(2026, 11, 5, 0, 1, 0))
    const evening = pickDailyTranslationLoadingStyle(new Date(2026, 11, 5, 23, 59, 59))
    expect(morning).toBe(evening)
    expect(isConcreteTranslationLoadingStyle(morning)).toBe(true)
    expect(isConcreteTranslationLoadingStyle(pickDailyTranslationLoadingStyle())).toBe(true)
    expect(isConcreteTranslationLoadingStyle(pickDailyTranslationLoadingStyle(new Date(1969, 11, 31)))).toBe(true)

    const count = translationLoadingStyleOptions.length
    // 从完整 23 天周期的起点（本地日序号可整除 23）出发，验证单周期遍历全部 23 种具象样式且不重复。
    const baseDayNumber = Math.floor(Date.UTC(2026, 0, 1) / 86_400_000)
    const offsetToCycleStart = (count - (baseDayNumber % count)) % count
    const seen = new Set<string>()
    for (let day = 0; day < count; day += 1) {
      const date = new Date(2026, 0, 1 + offsetToCycleStart + day)
      seen.add(pickDailyTranslationLoadingStyle(date))
    }
    expect(seen.size).toBe(count)

    expect(pickRandomTranslationLoadingStyle(() => 0)).toBe(translationLoadingStyleOptions[0].value)
    expect(pickRandomTranslationLoadingStyle(() => 1)).toBe(translationLoadingStyleOptions.at(-1)?.value)
    expect(pickRandomTranslationLoadingStyle(() => Number.NaN)).toBe(translationLoadingStyleOptions[0].value)
    expect(pickRandomTranslationLoadingStyle(() => -0.5)).toBe(translationLoadingStyleOptions[0].value)
    expect(pickRandomTranslationLoadingStyle(() => 0, translationLoadingStyleOptions[0].value))
      .toBe(translationLoadingStyleOptions[1].value)
    expect(isConcreteTranslationLoadingStyle(pickRandomTranslationLoadingStyle())).toBe(true)

    expect(resolveTranslationLoadingStyle('aurora')).toBe('aurora')
    expect(resolveTranslationLoadingStyle('invalid')).toBe('ring')
    expect(resolveTranslationLoadingStyle('daily-random', {date: new Date(2026, 11, 5)})).toBe(morning)
    expect(resolveTranslationLoadingStyle('each-random', {random: () => 0, previousStyle: translationLoadingStyleOptions[0].value}))
      .toBe(translationLoadingStyleOptions[1].value)
  })

  it('创建指示器时正确解析每日随机、每次随机并支持离屏暂停标记', () => {
    const {document} = parseHTML('<html><body></body></html>')
    const date = new Date(2026, 11, 5)
    const daily = createTranslationLoadingIndicator(document, {
      style: 'daily-random',
      animated: true,
      paused: true,
      date,
    })
    expect(daily.getAttribute('data-fr-loading-style')).toBe(pickDailyTranslationLoadingStyle(date))
    expect(daily.getAttribute('data-fr-paused')).toBe('true')

    const first = createTranslationLoadingIndicator(document, {
      style: 'each-random',
      animated: true,
      random: () => 0,
    })
    const second = createTranslationLoadingIndicator(document, {
      style: 'each-random',
      animated: true,
      random: () => 0,
    })
    expect(isConcreteTranslationLoadingStyle(first.getAttribute('data-fr-loading-style'))).toBe(true)
    expect(isConcreteTranslationLoadingStyle(second.getAttribute('data-fr-loading-style'))).toBe(true)
    expect(second.getAttribute('data-fr-loading-style')).not.toBe(first.getAttribute('data-fr-loading-style'))
    expect(first.hasAttribute('data-fr-paused')).toBe(false)
  })

  it('每种注册样式都在独立 Shadow Root 内生成固定结构', () => {
    const {document} = parseHTML('<html><body></body></html>')

    for (const option of translationLoadingStyleOptions) {
      const indicator = createTranslationLoadingIndicator(document, {
        style: option.value,
        animated: true,
      })

      expect(indicator.classList.contains('fluent-read-loading')).toBe(true)
      expect(indicator.getAttribute('data-fr-loading-style')).toBe(option.value)
      expect(indicator.getAttribute('data-fr-motion')).toBe('animated')
      expect(indicator.getAttribute('aria-hidden')).toBe('true')
      expect(indicator.getAttribute('translate')).toBe('no')
      expect(indicator.style.getPropertyValue('width')).toBe('16px')
      expect(indicator.style.getPropertyValue('animation')).toBe('none')
      expect(indicator.shadowRoot).toBeNull()
    }
  })

  it('每种注册样式都在隔离样式表中有对应规则，且新增趣味样式八语文案完整', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/ui/styles/translation-loading-indicator.css'), 'utf8')
    expect(translationLoadingStyleOptions).toHaveLength(23)
    for (const option of translationLoadingStyleOptions) {
      expect(css, option.value).toContain(`:host([data-fr-loading-style="${option.value}"])`)
    }
    expect(css).toContain(':host([data-fr-motion="static"]) .fr-loading-visual::before')
    expect(css).toContain(':host([data-fr-paused="true"]) .fr-loading-visual')
    expect(css).toContain('animation-play-state: paused !important')
    expect(css).toContain('.fr-loading-visual::before')

    const chineseKeys = Object.keys(translationLoadingStylesChineseMessages).sort()
    expect(chineseKeys).toHaveLength(22)
    for (const [locale, catalog] of Object.entries(translationLoadingStylesMessages)) {
      expect(Object.keys(catalog).sort(), locale).toEqual(chineseKeys)
      expect(catalog['settings.advanced.translationLoadingStyle.dailyRandom.todayBadge'], locale).toContain('{style}')
      for (const value of Object.values(catalog)) {
        expect(value.trim(), locale).not.toBe('')
      }
    }
  })

  it('系统减少动态效果的偏好优先于总动画开关', () => {
    const reducedMotion = {matchMedia: () => ({matches: true}) as MediaQueryList}
    const regularMotion = {matchMedia: () => ({matches: false}) as MediaQueryList}

    expect(shouldAnimateTranslationLoading(false, regularMotion)).toBe(false)
    expect(shouldAnimateTranslationLoading(true, reducedMotion)).toBe(false)
    expect(shouldAnimateTranslationLoading(true, regularMotion)).toBe(true)
    expect(shouldAnimateTranslationLoading(true, null)).toBe(true)
    expect(shouldAnimateTranslationLoading(true)).toBe(true)
    expect(shouldAnimateTranslationLoading(true, {matchMedia: () => { throw new Error('blocked') }})).toBe(true)
  })

  it('关闭总动画时为所选样式生成静态兼容状态', () => {
    const {document} = parseHTML('<html><body></body></html>')
    const indicator = createTranslationLoadingIndicator(document, {
      style: 'dots',
      animated: false,
    })

    expect(indicator.getAttribute('data-fr-motion')).toBe('static')
    expect(indicator.classList.contains('static')).toBe(false)
    expect(indicator.hasAttribute('data-fr-cache')).toBe(false)
  })

  it('缓存状态只通过隔离宿主属性改变内部色彩', () => {
    const {document} = parseHTML('<html><body></body></html>')
    const indicator = createTranslationLoadingIndicator(document, {
      style: 'ring',
      animated: true,
      cacheHit: true,
    })

    expect(indicator.getAttribute('data-fr-cache')).toBe('true')
    expect(indicator.style.getPropertyValue('border')).toBe('0')
  })

  it('在同一 Document 的多个 closed ShadowRoot 之间共享一次 CSSStyleSheet', () => {
    const {document} = parseHTML('<html><body></body></html>')
    let constructed = 0
    let replaced = 0
    class FakeCSSStyleSheet {
      replaceSync() {
        replaced += 1
      }
      constructor() {
        constructed += 1
      }
    }
    const runtime = installStylesheetRuntime(document, {sheetConstructor: FakeCSSStyleSheet})

    try {
      const first = createTranslationLoadingIndicator(document, {style: 'ring', animated: true})
      const second = createTranslationLoadingIndicator(document, {style: 'dots', animated: false})

      expect(first.shadowRoot).toBeNull()
      expect(second.shadowRoot).toBeNull()
      expect(constructed).toBe(1)
      expect(replaced).toBe(1)
      expect(runtime.roots).toHaveLength(2)
      expect(runtime.roots[0].appended).toHaveLength(1)
      expect(runtime.roots[1].appended).toHaveLength(1)
      expect((runtime.roots[0].appended[0] as HTMLElement).tagName).toBe('SPAN')
      const firstSheets = runtime.roots[0].adoptedStyleSheets as unknown[]
      const secondSheets = runtime.roots[1].adoptedStyleSheets as unknown[]
      expect(firstSheets).toHaveLength(1)
      expect(secondSheets[0]).toBe(firstSheets[0])
    } finally {
      runtime.restore()
    }
  })

  it('为不同 Document 构造彼此隔离的样式表', () => {
    const firstDocument = parseHTML('<html><body></body></html>').document
    const secondDocument = parseHTML('<html><body></body></html>').document
    let constructed = 0
    class FakeCSSStyleSheet {
      replaceSync() {}
      constructor() {
        constructed += 1
      }
    }
    const firstRuntime = installStylesheetRuntime(firstDocument, {sheetConstructor: FakeCSSStyleSheet})
    createTranslationLoadingIndicator(firstDocument, {style: 'minimal', animated: true})
    const firstSheet = (firstRuntime.roots[0].adoptedStyleSheets as unknown[])[0]
    firstRuntime.restore()
    const secondRuntime = installStylesheetRuntime(secondDocument, {sheetConstructor: FakeCSSStyleSheet})

    try {
      createTranslationLoadingIndicator(secondDocument, {style: 'minimal', animated: true})

      expect(constructed).toBe(2)
      expect(firstSheet).not.toBe((secondRuntime.roots[0].adoptedStyleSheets as unknown[])[0])
    } finally {
      secondRuntime.restore()
    }
  })

  it('CSSStyleSheet 不可用时保留 style 回退', () => {
    const {document} = parseHTML('<html><body></body></html>')
    const runtime = installStylesheetRuntime(document)

    try {
      createTranslationLoadingIndicator(document, {style: 'minimal', animated: true})

      expect(runtime.roots[0].adoptedStyleSheets).toEqual([])
      expect(runtime.roots[0].appended).toHaveLength(2)
      expect((runtime.roots[0].appended[0] as HTMLStyleElement).tagName).toBe('STYLE')
    } finally {
      runtime.restore()
    }
  })

  it('CSSStyleSheet 缺少 replaceSync 时保留 style 回退', () => {
    const {document} = parseHTML('<html><body></body></html>')
    class MissingReplaceSync {}
    const runtime = installStylesheetRuntime(document, {sheetConstructor: MissingReplaceSync})

    try {
      createTranslationLoadingIndicator(document, {style: 'minimal', animated: true})
      expect(runtime.roots[0].appended).toHaveLength(2)
      expect((runtime.roots[0].appended[0] as HTMLStyleElement).tagName).toBe('STYLE')
    } finally {
      runtime.restore()
    }
  })

  it('构造、replaceSync 或 adoption 失败时都安全回退到 style', () => {
    const failingConstructorDocument = parseHTML('<html><body></body></html>').document
    class ThrowingConstructor {
      constructor() {
        throw new Error('construct failed')
      }
    }
    const constructorRuntime = installStylesheetRuntime(failingConstructorDocument, {sheetConstructor: ThrowingConstructor})

    const failingReplaceDocument = parseHTML('<html><body></body></html>').document
    class ThrowingReplace {
      replaceSync() {
        throw new Error('replace failed')
      }
    }
    const replaceRuntime = installStylesheetRuntime(failingReplaceDocument, {sheetConstructor: ThrowingReplace})
    createTranslationLoadingIndicator(failingConstructorDocument, {style: 'minimal', animated: true})
    constructorRuntime.restore()
    createTranslationLoadingIndicator(failingReplaceDocument, {style: 'minimal', animated: true})
    replaceRuntime.restore()

    const failingAdoptDocument = parseHTML('<html><body></body></html>').document
    class WorkingSheet {
      replaceSync() {}
    }
    const adoptRuntime = installStylesheetRuntime(failingAdoptDocument, {
      sheetConstructor: WorkingSheet,
      adoptThrows: true,
    })

    try {
      createTranslationLoadingIndicator(failingAdoptDocument, {style: 'minimal', animated: true})

      expect(adoptRuntime.roots[0].appended).toHaveLength(2)
    } finally {
      adoptRuntime.restore()
    }
  })

  it('adoptedStyleSheets 不是数组时安全回退到 style', () => {
    const {document} = parseHTML('<html><body></body></html>')
    class WorkingSheet {
      replaceSync() {}
    }
    const runtime = installStylesheetRuntime(document, {
      sheetConstructor: WorkingSheet,
      adoptedStyleSheets: null,
    })

    try {
      createTranslationLoadingIndicator(document, {style: 'minimal', animated: true})
      expect(runtime.roots[0].appended).toHaveLength(2)
    } finally {
      runtime.restore()
    }
  })
})
