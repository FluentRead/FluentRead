/**
 * @file src/app/popup/pageActions.ts
 * 文件职责：管理 Popup 的标签页状态读取、全文/局部操作和站点规则即时翻译归属。
 * 主要内容：区分状态读取、页面翻译与规则保存的操作归属，确定来源丢失时立即提供重新打开指引；Thunderbird 接收端缺失时经后台复用按需脚本注入与角标同步，无打开邮件时继续返回打开邮件提示；新文档通知只触发去重的只读握手，合并在途完成通知且不撤销当前操作；写规则前复验实际标签页，确认后台保存后反馈；原生在线 PDF 交给扩展阅读器，导航和失活使旧回复失效。
 * 模块边界：只通过注入端口读取标签页、发送已有消息、提交站点字段补丁和修改界面状态，不直接访问存储、创建观察器或实现网页翻译。
 */
import {diagnoseFailure, normalizeDiagnostic, type Diagnostic} from '@/src/services/diagnostics'
import type {Config} from '@/src/core/config/model'
import {
  findBestSiteRuleMatch,
  isWildcardSitePattern,
  normalizeAlwaysTranslateDomains,
  normalizeDisabledExtensionDomains,
  normalizeNeverAutoTranslateDomains,
  normalizeSiteRulePattern,
  resolveSiteAutoTranslateState,
  type SiteScopeOptions,
} from '@/src/core/site-rules/subframeDomain'
import {isBrowserTabId} from '@/src/platform/browser/ids'
import {getPdfSourceUrl} from '@/src/features/document-translation/core/pdfSource'
import type {PopupActiveTab} from './pageContracts'
export type {PopupActiveTab} from './pageContracts'

export interface PopupPageState {
  tabId: number | null
  windowId?: number
  url: string
  domain: string
  wildcardDomain?: string | null
  translated: boolean
  busy: boolean
  savingRule: boolean
  highlightEnabled?: boolean
  highlightSupported?: boolean
  highlightKnown?: boolean
  highlightBusy?: boolean
}
export type PopupSiteRulePatch = Partial<Pick<Config, 'alwaysTranslateDomains' | 'neverAutoTranslateDomains' | 'disabledExtensionDomains'>>
export interface PopupPagePorts {
  state: PopupPageState
  config: () => Config
  active: () => boolean
  warning: () => string
  getTab: () => Promise<PopupActiveTab | undefined>
  send: (tabId: number, message: {type: string; action?: string; enabled?: boolean}) => Promise<unknown>
  sendRuntime?: (message: {type: string; tabId: number; action: 'fullPage' | 'restore'}) => Promise<unknown>
  persistRule: (patch: PopupSiteRulePatch) => Promise<void>
  openPdf?: (sourceUrl: string) => Promise<unknown>
  notice: (message: string, type?: 'success' | 'error') => void
  close: () => void
  translate: (key: string) => string
  onStatus?: (response: unknown) => void
  onFailure?: (diagnostic: Diagnostic) => void
  isAllowedFileSchemeAccess?: () => boolean | undefined | Promise<boolean | undefined>
  thunderbird: boolean
}

const THUNDERBIRD_MAIL_URL_PATTERN = /^(?:about:(?:3pane|message)$|(?:imap|mailbox|imap-message|mailbox-message|news|snews|nntp):)/iu
const THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE = 'thunderbirdTranslateMessageTab'
let siteScopeLoader: Promise<(input: string | URL) => SiteScopeOptions> | undefined

async function resolveSiteScope(url: string): Promise<SiteScopeOptions> {
  if (!/^https?:/iu.test(url.trim())) return {exact: '', wildcard: null}
  siteScopeLoader ??= import('@/src/core/site-rules/domain').then(mod => mod.getSiteScopeOptions)
  return (await siteScopeLoader)(url)
}

function defaultThunderbirdRuntimeSender(): PopupPagePorts['sendRuntime'] {
  const runtime = (globalThis as {browser?: {runtime?: {sendMessage?: (message: unknown) => Promise<unknown>}}}).browser?.runtime
  return typeof runtime?.sendMessage === 'function' ? message => runtime.sendMessage!(message) : undefined
}

function isSupportedTargetUrl(url: string, thunderbird: boolean): boolean {
  if (url === '' || /^(?:https?|file):/iu.test(url)) return true
  return thunderbird && THUNDERBIRD_MAIL_URL_PATTERN.test(url)
}

function isLocalFileUrl(url: string): boolean {
  return /^file:/iu.test(url)
}

async function isFileSchemeAccessAllowed(ports: PopupPagePorts): Promise<boolean | undefined> {
  const check = ports.isAllowedFileSchemeAccess
    ?? (globalThis as {browser?: {extension?: {isAllowedFileSchemeAccess?: () => boolean | undefined | Promise<boolean | undefined>}}}).browser?.extension?.isAllowedFileSchemeAccess
  if (typeof check !== 'function') return undefined
  try {
    const result = await check()
    return typeof result === 'boolean' ? result : undefined
  } catch { return undefined }
}

/** Safari 在默认“询问”权限下未注入内容脚本或遮蔽 tab.url 时，普通网页会命中 page-unavailable。 */
export function isSafariSiteAccessDiagnostic(url: string, diagnostic: Pick<Diagnostic, 'code'> | undefined): boolean {
  return diagnostic?.code === 'page-unavailable' && (url === '' || /^https?:/iu.test(url))
}

export function createPopupPageActions(ports: PopupPagePorts) {
  const {state} = ports
  let revision = 0, readSequence = 0, stateSequence = 0, operation: symbol | null = null
  let ruleOperation: symbol | null = null
  let documentToken: string | undefined
  type DocumentHint = {token: string; response: {isTranslated?: unknown; toolbarStatus?: unknown}}
  type DocumentProbe = {dirty: boolean; latest?: DocumentHint}
  let documentProbe: DocumentProbe | undefined
  const attemptedDocumentProbes = new Set<string>()
  function tokenOf(response: unknown): string | undefined {
    const value = (response as {documentToken?: unknown} | undefined)?.documentToken
    return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : undefined
  }
  function acceptStatus(response: unknown) {stateSequence += 1;documentToken = tokenOf(response);ports.onStatus?.(response)}
  function applyHighlightSnapshot(snapshot: unknown, supportedHint?: unknown): boolean {
    if (typeof supportedHint === 'boolean') state.highlightSupported = supportedHint
    if (!snapshot || typeof snapshot !== 'object') return state.highlightSupported !== false
    const record = snapshot as {enabled?: unknown; phase?: unknown}
    if (typeof record.enabled === 'boolean') {
      state.highlightEnabled = record.enabled
      state.highlightKnown = true
    }
    if (record.phase === 'unsupported') state.highlightSupported = false
    return state.highlightSupported !== false
  }
  const siteTarget = () => state.url || state.domain
  const disabled = () => Boolean(state.domain && findBestSiteRuleMatch(siteTarget(), ports.config().disabledExtensionDomains))
  function invalidate() {
    revision += 1;readSequence += 1;stateSequence += 1;operation = null;state.busy = false;state.highlightBusy = false
    documentProbe = undefined;attemptedDocumentProbes.clear()
    if (!ports.active()) {ruleOperation = null;state.savingRule = false}
  }
  function capture() {const captured = revision;return () => ports.active() && captured === revision}
  async function bindTab(tab: PopupActiveTab & {id: number}, isStillCurrent: () => boolean): Promise<boolean> {
    const url = tab.pendingUrl || tab.url || ''
    const scope = await resolveSiteScope(url)
    if (!isStillCurrent()) return false
    state.tabId = tab.id;state.windowId = tab.windowId;state.url = url;state.domain = scope.exact;state.wildcardDomain = scope.wildcard
    return true
  }
  async function hydrate() {
    if (!ports.active()) return
    ruleOperation = null;state.savingRule = false
    invalidate();const current = capture(), sequence = ++readSequence, statusVersion = stateSequence
    const stillHydrating = () => current() && sequence === readSequence && statusVersion === stateSequence
    documentToken = undefined;ports.onStatus?.(undefined)
    state.tabId = null;state.url = '';state.domain = '';state.wildcardDomain = null;state.translated = false
    state.highlightEnabled = false;state.highlightSupported = true;state.highlightKnown = false;state.highlightBusy = false
    try {
      const tab = await ports.getTab()
      if (!stillHydrating()) return
      if (!isBrowserTabId(tab?.id)) {ports.onFailure?.(diagnoseFailure(undefined, {reason: 'source-closed'}));return}
      if (!await bindTab(tab as PopupActiveTab & {id: number}, stillHydrating)) return
      if (ports.openPdf && getPdfSourceUrl(state.url)) return
      try {
        const response = await ports.send(tab.id, {type: 'getFullPageTranslationState'}) as {
          isTranslated?: unknown; informationHighlight?: unknown; informationHighlightSupported?: unknown
        } | undefined
        if (current() && sequence === readSequence && statusVersion === stateSequence) {
          state.translated = response?.isTranslated === true
          applyHighlightSnapshot(response?.informationHighlight, response?.informationHighlightSupported)
          acceptStatus(response)
        }
      } catch {if (current() && sequence === readSequence && statusVersion === stateSequence) state.translated = false}
    } catch (error) {if (current() && sequence === readSequence && statusVersion === stateSequence) {
      ports.onFailure?.(diagnoseFailure(error))
      console.warn('[FluentRead] 无法读取当前网站', error)
    }}
  }
  function begin() {
    if (!ports.active() || state.busy || state.savingRule || !ports.config().on || disabled()) return
    const token = Symbol();operation = token;stateSequence += 1;state.busy = true
    const active = capture()
    return {current: () => active() && operation === token, finish: () => {if (operation === token) {operation = null;state.busy = false}}}
  }
  async function target(current: () => boolean) {
    const tab = await ports.getTab()
    if (!current()) return
    if (!isBrowserTabId(tab?.id)) throw new Error('No active tab')
    const nextUrl = tab.pendingUrl || tab.url || ''
    if (state.tabId !== null && (state.tabId !== tab.id || state.url !== nextUrl)) {
      // 新页面先读取自己的真值，旧页面的 restore/fullPage 意图不能移交给它。
      await hydrate();return
    }
    if (state.tabId === tab.id && state.url === nextUrl) {state.windowId = tab.windowId;return tab.id}
    if (!await bindTab(tab as PopupActiveTab & {id: number}, current)) return
    return tab.id
  }
  async function translate(action: 'fullPage' | 'restore' | 'section', success: (response: {isTranslated?: unknown}) => void, failure: string, allowPdf = false) {
    const task = begin();if (!task) return
    let responseVersion: number | undefined
    try {
      const tabId = await target(task.current);if (tabId === undefined || !task.current()) return
      const pdfSource = allowPdf ? getPdfSourceUrl(state.url) : null
      if (pdfSource && ports.openPdf) {
        await ports.openPdf(pdfSource)
        if (task.current()) ports.close()
        return
      }
      if (allowPdf && action !== 'restore') {
        const warning = ports.warning();if (warning) {ports.notice(warning, 'error');ports.onFailure?.(diagnoseFailure(undefined, {reason: 'configuration'}));return}
      }
      responseVersion = stateSequence
      let response: {status?: unknown; isTranslated?: unknown} | undefined
      try {
        response = await ports.send(tabId, {type: 'contextMenuTranslate', action}) as {status?: unknown; isTranslated?: unknown} | undefined
      } catch (error) {
        if (!ports.thunderbird || (action !== 'fullPage' && action !== 'restore') || diagnoseFailure(error).code !== 'page-unavailable') {
          throw error
        }
        const sendRuntime = ports.sendRuntime ?? defaultThunderbirdRuntimeSender()
        if (!sendRuntime) throw error
        let fallback: {status?: unknown; isTranslated?: unknown} | undefined
        try {
          fallback = await sendRuntime({type: THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE, tabId, action}) as {status?: unknown; isTranslated?: unknown} | undefined
        } catch {
          throw error
        }
        if (fallback?.status !== 'success' && fallback?.status !== 'failed') throw error
        response = fallback
      }
      if (!task.current() || ((action === 'fullPage' || action === 'restore') && responseVersion !== stateSequence)) return
      if (response?.status !== 'success') {
        acceptStatus(response)
        responseVersion = stateSequence
        const diagnostic = normalizeDiagnostic((response as {diagnostic?: unknown} | undefined)?.diagnostic)
        if (diagnostic && ports.onFailure) {ports.onFailure(diagnostic);return}
        throw response || new Error('Translation failed')
      }
      acceptStatus(response)
      success(response)
    } catch (error) {if (task.current() && (responseVersion === undefined || action === 'section' || responseVersion === stateSequence)) {
      const diagnostic = diagnoseFailure(error, {online: typeof navigator === 'undefined' ? undefined : navigator.onLine})
      let effectiveDiagnostic = diagnostic.code !== 'source-closed' && responseVersion !== undefined && !isSupportedTargetUrl(state.url, ports.thunderbird)
        ? diagnoseFailure(undefined, {reason: 'unsupported-page'}) : diagnostic
      if (effectiveDiagnostic.code === 'page-unavailable' && responseVersion !== undefined && isLocalFileUrl(state.url)) {
        const allowed = await isFileSchemeAccessAllowed(ports)
        if (!task.current()) return
        if (allowed !== true) effectiveDiagnostic = diagnoseFailure(undefined, {reason: 'local-file-access-required'})
      }
      if (!ports.thunderbird || action === 'section' || effectiveDiagnostic.code === 'page-unavailable') {
        ports.notice(effectiveDiagnostic.code === 'local-file-access-required' ? ports.translate(effectiveDiagnostic.titleKey) : failure, 'error')
      }
      ports.onFailure?.(effectiveDiagnostic)
    }}
    finally {task.finish()}
  }
  function toggle() {
    if (!ports.active() || state.busy || !ports.config().on || disabled()) return
    const action = state.translated ? 'restore' : 'fullPage'
    return translate(action, response => {state.translated = typeof response.isTranslated === 'boolean' ? response.isTranslated : action === 'fullPage'},
      ports.thunderbird ? ports.translate('diagnostics.thunderbird.openEmailFirst') : '当前页面暂不支持翻译，请刷新后重试', true)
  }
  async function retry() {
    if (!ports.active() || state.busy || state.savingRule) return
    const current = capture(), tabId = state.tabId, url = state.url
    if (state.translated) await toggle()
    if (current() && state.tabId === tabId && state.url === url && !state.translated) await toggle()
  }
  function section() {
    if (!ports.active() || state.busy || !ports.config().on || disabled()) return
    return translate('section', () => ports.close(), ports.translate('popup.sectionTranslationUnavailable'), true)
  }
  async function toggleHighlight() {
    if (!ports.active() || state.highlightBusy || state.savingRule || !ports.config().on || disabled() || state.highlightSupported === false) return
    const current = capture()
    state.highlightBusy = true
    try {
      const tabId = await target(current)
      if (tabId === undefined || !current()) return
      let enabled = state.highlightEnabled === true
      if (!state.highlightKnown) {
        const read = await ports.send(tabId, {type: 'GET_INFORMATION_HIGHLIGHT_STATE'}) as {success?: unknown; state?: {enabled?: unknown; phase?: unknown}} | undefined
        if (!current()) return
        if (read?.success !== true || !read.state) {
          state.highlightSupported = false
          return
        }
        if (!applyHighlightSnapshot(read.state)) return
        enabled = state.highlightEnabled === true
      }
      const response = await ports.send(tabId, {type: 'SET_INFORMATION_HIGHLIGHT_ENABLED', enabled: !enabled}) as {success?: unknown; state?: {enabled?: unknown; phase?: unknown}} | undefined
      if (!current()) return
      if (response?.success === true && response.state) {
        applyHighlightSnapshot(response.state)
      } else {
        applyHighlightSnapshot(response?.state)
        ports.notice(ports.translate('informationHighlight.pageUnavailable'), 'error')
      }
    } catch {
      if (current()) {
        state.highlightSupported = false
        ports.notice(ports.translate('informationHighlight.pageUnavailable'), 'error')
      }
    } finally {
      if (current()) state.highlightBusy = false
    }
  }
  function beginRule(enabled: boolean, interrupt = false, scopePattern?: string) {
    const pattern = normalizeSiteRulePattern(scopePattern || state.domain)
    if (!ports.active() || state.savingRule || (!interrupt && state.busy) || !state.domain || !pattern || state.tabId === null || typeof enabled !== 'boolean') return
    const token = Symbol(), before = revision, tabId = state.tabId, url = state.url, domain = state.domain
    ruleOperation = token;state.savingRule = true
    // 配置提交会同步使页面翻译失效；已验证的保存意图仍归属于原网站。
    const current = () => ports.active() && ruleOperation === token && state.tabId === tabId && state.url === url && state.domain === domain
    return {domain, pattern, current, validating: () => current() && before === revision,
      finish: () => {if (ruleOperation === token) {ruleOperation = null;state.savingRule = false}}}
  }
  async function saveRulePatch(
    patch: PopupSiteRulePatch,
    targetLabel: string,
    task: NonNullable<ReturnType<typeof beginRule>>,
    verify: () => boolean,
    interruptDisabled = false,
  ) {
    const cfg = ports.config()
    if (patch.alwaysTranslateDomains !== undefined) cfg.alwaysTranslateDomains = patch.alwaysTranslateDomains
    if (patch.neverAutoTranslateDomains !== undefined) cfg.neverAutoTranslateDomains = patch.neverAutoTranslateDomains
    if (patch.disabledExtensionDomains !== undefined) {
      cfg.disabledExtensionDomains = patch.disabledExtensionDomains
      invalidate()
      if (interruptDisabled) state.translated = false
    }
    try {await ports.persistRule(patch)}
    catch {if (task.current()) ports.notice(`未能保存 ${targetLabel} 的网站设置，请重试`, 'error');return false}
    return task.current() && verify()
  }
  async function setDisabled(enabled: boolean, scopePattern?: string) {
    const task = beginRule(enabled, true, scopePattern);if (!task) return
    try {
      const tabId = await target(task.validating);if (tabId === undefined || !task.validating()) return
      const domains = normalizeDisabledExtensionDomains(ports.config().disabledExtensionDomains)
      const matched = findBestSiteRuleMatch(siteTarget(), domains)
      const effectivePattern = enabled
        ? task.pattern
        : domains.includes(task.pattern) ? task.pattern : (matched?.pattern || task.pattern)
      const next = enabled
        ? (domains.includes(effectivePattern) ? domains : [...domains, effectivePattern])
        : domains.filter(item => item !== effectivePattern)
      const saved = await saveRulePatch(
        {disabledExtensionDomains: next},
        effectivePattern,
        task,
        () => normalizeDisabledExtensionDomains(ports.config().disabledExtensionDomains).includes(effectivePattern) === enabled,
        enabled,
      )
      if (!saved) return
      ports.notice(enabled ? `已在 ${effectivePattern} 禁用扩展` : `已恢复 ${effectivePattern} 的扩展`)
    } catch {if (task.current()) ports.notice('无法读取当前网站，请重试', 'error')}
    finally {task.finish()}
  }
  async function setNeverAutoTranslate(enabled: boolean, scopePattern?: string) {
    const task = beginRule(enabled, false, scopePattern);if (!task) return
    try {
      const tabId = await target(task.validating);if (tabId === undefined || !task.validating()) return
      const cfg = ports.config(), pattern = task.pattern
      if (disabled()) {ports.notice(`当前已在 ${task.domain} 禁用扩展，请先恢复扩展`);return}
      const alwaysList = normalizeAlwaysTranslateDomains(cfg.alwaysTranslateDomains)
      const neverList = normalizeNeverAutoTranslateDomains(cfg.neverAutoTranslateDomains)
      if (enabled) {
        const nextNever = neverList.includes(pattern) ? neverList : [...neverList, pattern]
        const nextAlways = alwaysList.filter(item => item !== pattern)
        const patch: PopupSiteRulePatch = {neverAutoTranslateDomains: nextNever}
        if (nextAlways.length !== alwaysList.length) patch.alwaysTranslateDomains = nextAlways
        const saved = await saveRulePatch(
          patch,
          pattern,
          task,
          () => normalizeNeverAutoTranslateDomains(ports.config().neverAutoTranslateDomains).includes(pattern),
        )
        if (!saved) return
        ports.notice(`已排除 ${pattern} 的自动翻译，仍可手动翻译`)
        return
      }
      const autoState = resolveSiteAutoTranslateState(siteTarget(), {...cfg, on: true, disabledExtensionDomains: []})
      const effectivePattern = neverList.includes(pattern)
        ? pattern
        : (autoState.reason === 'excluded-by-rule' ? autoState.matchedPattern! : pattern)
      const nextNever = neverList.filter(item => item !== effectivePattern)
      const saved = await saveRulePatch(
        {neverAutoTranslateDomains: nextNever},
        effectivePattern,
        task,
        () => !normalizeNeverAutoTranslateDomains(ports.config().neverAutoTranslateDomains).includes(effectivePattern),
      )
      if (!saved) return
      ports.notice(`已取消 ${effectivePattern} 的不自动翻译规则`)
    } catch {if (task.current()) ports.notice('无法读取当前网站，请重试', 'error')}
    finally {task.finish()}
  }
  async function setAlways(enabled: boolean, scopePattern?: string) {
    const task = beginRule(enabled, false, scopePattern);if (!task) return
    try {
      const tabId = await target(task.validating);if (tabId === undefined || !task.validating()) return
      const cfg = ports.config(), pattern = task.pattern
      const alwaysList = normalizeAlwaysTranslateDomains(cfg.alwaysTranslateDomains)
      const neverList = normalizeNeverAutoTranslateDomains(cfg.neverAutoTranslateDomains)
      const scopeProbeTarget = isWildcardSitePattern(pattern)
        ? `fr-scope-probe.${pattern.slice(2)}`
        : siteTarget()
      if (disabled()) {ports.notice(`当前已在 ${task.domain} 禁用扩展，请先恢复扩展`);return}
      if (enabled) {
        if (cfg.autoTranslate && resolveSiteAutoTranslateState(scopeProbeTarget, {
          on: true,
          autoTranslate: true,
          alwaysTranslateDomains: alwaysList,
          neverAutoTranslateDomains: neverList,
          disabledExtensionDomains: [],
        }).shouldAutoTranslate) {
          ports.notice('所有网站自动翻译已开启，请在完整设置中关闭全局开关');return
        }
        const nextNever = neverList.filter(item => item !== pattern)
        const autoAfterUnexclude = resolveSiteAutoTranslateState(scopeProbeTarget, {
          on: true,
          autoTranslate: cfg.autoTranslate === true,
          alwaysTranslateDomains: alwaysList,
          neverAutoTranslateDomains: nextNever,
          disabledExtensionDomains: [],
        }).shouldAutoTranslate
        const needAlways = !autoAfterUnexclude || (nextNever.length === neverList.length && !cfg.autoTranslate)
        const nextAlways = needAlways
          ? (alwaysList.includes(pattern) ? alwaysList : [...alwaysList, pattern])
          : alwaysList
        const patch: PopupSiteRulePatch = {}
        if (needAlways) patch.alwaysTranslateDomains = nextAlways
        if (nextNever.length !== neverList.length) patch.neverAutoTranslateDomains = nextNever
        const saved = await saveRulePatch(
          patch,
          pattern,
          task,
          () => (needAlways ? normalizeAlwaysTranslateDomains(ports.config().alwaysTranslateDomains).includes(pattern) : true)
            && !normalizeNeverAutoTranslateDomains(ports.config().neverAutoTranslateDomains).includes(pattern),
        )
        if (!saved) return
        if (!cfg.on) {ports.notice(`已保存 ${pattern}，启动插件后生效`);return}
        if (disabled()) {ports.notice(`已保存 ${pattern}，恢复扩展后生效`);return}
        const warning = ports.warning();if (warning) {ports.notice(`已保存 ${pattern}；${warning}`, 'error');return}
        if (state.translated) {ports.notice(`已开启 ${pattern} 的始终翻译`);return}
        task.finish()
        await translate('fullPage', response => {
          if (!resolveSiteAutoTranslateState(siteTarget(), ports.config()).shouldAutoTranslate) return
          state.translated = response.isTranslated !== false;ports.notice(`已开启 ${pattern} 的始终翻译`)
        }, `已保存 ${pattern}，当前网页请刷新后重试`)
        return
      }
      const nextAlways = alwaysList.filter(item => item !== pattern)
      const stillAuto = resolveSiteAutoTranslateState(scopeProbeTarget, {
        on: true,
        autoTranslate: cfg.autoTranslate === true,
        alwaysTranslateDomains: nextAlways,
        neverAutoTranslateDomains: neverList,
        disabledExtensionDomains: [],
      }).shouldAutoTranslate
      if (stillAuto) {
        // 当前页面仍受通配规则（如 *.linux.do）或全局自动翻译覆盖：添加精确排除，不删除上层通配规则。
        const nextNever = [...neverList, pattern]
        const patch: PopupSiteRulePatch = {neverAutoTranslateDomains: nextNever}
        if (nextAlways.length !== alwaysList.length) patch.alwaysTranslateDomains = nextAlways
        const saved = await saveRulePatch(
          patch,
          pattern,
          task,
          () => normalizeNeverAutoTranslateDomains(ports.config().neverAutoTranslateDomains).includes(pattern),
        )
        if (!saved) return
        ports.notice(`已排除 ${pattern} 的自动翻译，仍可手动翻译`)
        return
      }
      const saved = await saveRulePatch(
        {alwaysTranslateDomains: nextAlways},
        pattern,
        task,
        () => !normalizeAlwaysTranslateDomains(ports.config().alwaysTranslateDomains).includes(pattern),
      )
      if (!saved) return
      ports.notice(`已关闭 ${pattern} 的始终翻译，当前网页保持不变`)
    } catch {if (task.current()) ports.notice('无法读取当前网站，请重试', 'error')}
    finally {task.finish()}
  }
  async function setAutoTranslateMode(mode: 'default' | 'always' | 'never', scopePattern?: string) {
    if (mode === 'always') return setAlways(true, scopePattern)
    if (mode === 'never') return setNeverAutoTranslate(true, scopePattern)
    const task = beginRule(false, false, scopePattern);if (!task) return
    try {
      const tabId = await target(task.validating);if (tabId === undefined || !task.validating()) return
      const cfg = ports.config(), pattern = task.pattern
      if (disabled()) {ports.notice(`当前已在 ${task.domain} 禁用扩展，请先恢复扩展`);return}
      const alwaysList = normalizeAlwaysTranslateDomains(cfg.alwaysTranslateDomains)
      const neverList = normalizeNeverAutoTranslateDomains(cfg.neverAutoTranslateDomains)
      const nextAlways = alwaysList.filter(item => item !== pattern)
      const nextNever = neverList.filter(item => item !== pattern)
      const patch: PopupSiteRulePatch = {}
      if (nextAlways.length !== alwaysList.length) patch.alwaysTranslateDomains = nextAlways
      if (nextNever.length !== neverList.length) patch.neverAutoTranslateDomains = nextNever
      if (patch.alwaysTranslateDomains === undefined && patch.neverAutoTranslateDomains === undefined) return
      const saved = await saveRulePatch(
        patch,
        pattern,
        task,
        () => !normalizeAlwaysTranslateDomains(ports.config().alwaysTranslateDomains).includes(pattern)
          && !normalizeNeverAutoTranslateDomains(ports.config().neverAutoTranslateDomains).includes(pattern),
      )
      if (!saved) return
      ports.notice(`已恢复 ${pattern} 的默认自动翻译规则`)
    } catch {if (task.current()) ports.notice('无法读取当前网站，请重试', 'error')}
    finally {task.finish()}
  }
  /** 广播不能自行建立文档身份；向当前顶层文档只读复验，且不清 busy 或转移页面操作。 */
  function probeCurrentDocument(token: string, response: {isTranslated?: unknown; toolbarStatus?: unknown}) {
    const phase = typeof response.toolbarStatus === 'string' && ['idle', 'translating', 'translated', 'error'].includes(response.toolbarStatus) ? response.toolbarStatus : 'unknown'
    if (documentProbe) {documentProbe.dirty = true;documentProbe.latest = {token, response: {isTranslated: response.isTranslated === true, toolbarStatus: phase}};return}
    const attempt = `${token}:${phase}:${response.isTranslated === true}`
    if (attemptedDocumentProbes.has(attempt)) return
    attemptedDocumentProbes.add(attempt)
    const probe: DocumentProbe = {dirty: false}, owned = capture(), tabId = state.tabId, url = state.url
    documentProbe = probe
    const currentOwner = () => owned() && state.tabId === tabId && state.url === url
      && ports.config().on && !disabled() && !state.savingRule
    const current = () => documentProbe === probe && currentOwner()
    async function read() {
      const version = stateSequence
      try {
        const tab = await ports.getTab()
        if (!current() || !isBrowserTabId(tabId) || tab?.id !== tabId || (tab.pendingUrl || tab.url || '') !== url) return
        const snapshot = await ports.send(tabId, {type: 'getFullPageTranslationState'}) as {status?: unknown; isTranslated?: unknown} | undefined
        if (!current() || version !== stateSequence || snapshot?.status !== 'success' || !tokenOf(snapshot)) return
        state.translated = snapshot.isTranslated === true;acceptStatus(snapshot)
      } catch { /* 只读握手失败保留原状态；不安排计时重试，也不启动供应商请求。 */ }
    }
    void (async () => {
      await read()
      // 查询途中可能先收到最终结果、后收到旧快照；绑定后再合并读取一次即可，此后同令牌广播直接生效。
      if (probe.dirty && current()) {probe.dirty = false;probe.latest = undefined;await read()}
    })().finally(() => {
      if (documentProbe !== probe) return
      documentProbe = undefined
      // 尾读期间又出现新文档或新阶段时，再消费一次尚未覆盖的事件；相同 token/阶段由 attempt 去重。
      if (probe.dirty && probe.latest && currentOwner()) probeCurrentDocument(probe.latest.token, probe.latest.response)
    })
  }
  function receiveStatus(tabId: number | undefined, url: string | undefined, response: {isTranslated?: unknown; documentToken?: unknown; toolbarStatus?: unknown}) {
    if (!ports.active() || !ports.config().on || disabled() || state.savingRule || tabId !== state.tabId || (!ports.thunderbird && url !== undefined && url !== state.url)) return
    const incomingToken = tokenOf(response)
    if (!incomingToken) return
    if (!documentToken || incomingToken !== documentToken) {probeCurrentDocument(incomingToken, response);return}
    stateSequence += 1;state.translated = response.isTranslated === true;ports.onStatus?.(response)
  }
  return {hydrate, toggle, retry, receiveStatus, section, toggleHighlight, setAlways, setNeverAutoTranslate, setAutoTranslateMode, setDisabled, invalidate}
}
