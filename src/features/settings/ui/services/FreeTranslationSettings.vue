<!--
 * @file src/features/settings/ui/services/FreeTranslationSettings.vue
 * 文件职责：编辑免费翻译服务组合的启停、选择策略、邮箱与等待时间。
 * 目录可用性：已从目录移除的线路隐藏并从界面分流和顺序中排除，保存的池成员和位置保留到加回时。
 * 主要内容：策略选择与启用数量默认可见，全部服务的启停、连接结果、耗时、分流参考和可选邮箱放在常驻展开、不可折叠的设置卡片中；B站翻译仅标注免费；Safari 单独呈现实际域授权并在真实点击中逐线路申请，权限查询有界且切换时取消等待；撤权与重新激活时复查域权限，自己授权后的事件不取消原点击；错误保留翻译键，等待上限以完整七语帮助说明逐服务与总预算，不承诺外部服务恢复时间；仅活跃的分流视图合并读取后台快照，隐藏或切换时取消等待和旧事件，邮箱草稿只在所属配置提交。
 * 模块边界：只修改传入的配置，由设置页统一持久化；通过平台端口管理 Safari 授权，只读取不含凭据的后台权重快照，不请求翻译或更改启用顺序。
 -->
<template>
  <div class="free-translation-settings" :class="{'is-advanced': advanced}" data-free-translation-settings>
    <template v-if="!advanced">
      <p v-if="safariPermissionBannerVisible" class="mode-help" data-safari-free-pool role="status">{{ t('safari.freePool.policy') }} · {{ permissionSummary }}</p>
      <div class="mode-picker" role="radiogroup" :aria-label="translateLegacy('免费翻译选择模式')">
        <label class="mode-option" :class="{ 'is-selected': mode === 'balanced' }"><input type="radio" name="free-translation-mode" value="balanced" :checked="mode === 'balanced'" :aria-label="t('settings.services.freeWeights.mode')" :disabled="!active" :onChange="actions.setMode.bind(null, 'balanced')" /><span>{{ t('settings.services.freeWeights.mode') }}</span></label>
        <label class="mode-option" :class="{ 'is-selected': mode === 'sequential' }"><input type="radio" name="free-translation-mode" value="sequential" :checked="mode === 'sequential'" :aria-label="translateLegacy('优先顺序')" :disabled="!active" :onChange="actions.setMode.bind(null, 'sequential')" /><span>{{ translateLegacy('优先顺序') }}</span></label>
      </div>
      <p class="mode-help">{{ mode === 'balanced' ? t('settings.services.freeWeights.strategy') : translateLegacy('依次调用启用的免费接口；可使用上下按钮调整顺序') }}</p>
      <p v-if="!isSequential && displayedWeightSnapshot.total === 0 && (!safariPermissions || permissionAccess?.grantedIds.length)" class="service-unavailable" role="status">{{ t('settings.services.freeWeights.unavailable') }}</p>
      <SettingsGroup class="free-provider-details" :title="t('settings.services.freeWeights.services')" data-free-provider-panel>
        <template #heading-extra>
          <span class="free-provider-status" :class="`is-${failedProviders.length ? 'warning' : 'neutral'}`" data-free-provider-summary>{{ providerSummary }}</span>
        </template>
      <section class="provider-section" :aria-label="translateLegacy(isSequential ? '免费翻译优先顺序' : '免费翻译服务组合')">
        <div v-if="!isSequential" class="routing-summary" data-testid="free-translation-weight-summary" :data-weight-total="displayedWeightSnapshot.total" :data-weight-observed-at="displayedWeightSnapshot.observedAt">
          <span>{{ t('settings.services.freeWeights.description') }}</span>
          <el-tooltip :content="t('settings.services.freeWeights.refresh', {minutes: refreshMinutes})"><span class="allocation-total">{{ t('settings.services.freeWeights.total', {total: formatPercentage(displayedWeightSnapshot.total)}) }}</span></el-tooltip>
        </div>
        <ol class="fallback-list" :class="{ 'is-sequential': isSequential }" :aria-label="translateLegacy(isSequential ? '免费翻译优先顺序' : '免费翻译服务组合')">
          <li v-for="provider in providers" :key="provider.id" :data-fallback-provider="provider.id" :class="{'is-disabled': !isEnabled(provider.id)}">
            <div class="provider-row">
              <span v-if="isSequential" class="provider-position" aria-hidden="true">{{ isEnabled(provider.id) ? order.indexOf(provider.id) + 1 : '—' }}</span>
              <ServiceIcon :service="provider.id" :label="translateLegacy(provider.label)" size="small" />
              <div class="provider-copy">
                <div class="provider-name"><el-tooltip :content="`${translateLegacy(provider.label)} · ${translateLegacy(provider.description)}`"><strong tabindex="0">{{ translateLegacy(provider.label) }}</strong></el-tooltip><ServiceNatureBadge :service="provider.id" /></div>
                <div class="provider-result">
                  <span class="provider-state" :class="`is-${providerState(provider.id)}`" :data-provider-state="provider.id" :data-provider-check-status="providerState(provider.id)" :title="providerStateTitle(provider.id)" role="status">{{ providerStateLabel(provider.id) }}</span>
                  <output v-if="providerDuration(provider.id) !== undefined" class="provider-duration" :data-provider-duration="provider.id" :aria-label="t('settings.services.freeWeights.testDuration', {duration: providerDuration(provider.id)})">{{ providerDuration(provider.id) }} ms</output>
                </div>
              </div>
              <div class="provider-actions">
                <button v-if="safariPermissions && isEnabled(provider.id) && !providerGranted(provider.id)" class="provider-permission" type="button"
                  :disabled="!active || permissionLoading || Boolean(grantingProvider) || !permissionAccess"
                  :aria-label="t('safari.freePool.allowProvider', {provider: translateLegacy(provider.label)})" :onClick="actions.allow.bind(null, provider.id)">{{ t('safari.freePool.allowProvider', {provider: translateLegacy(provider.label)}) }}</button>
                <button v-if="isSequential" type="button" :disabled="!active || !isEnabled(provider.id) || order.indexOf(provider.id) === 0" :aria-label="`${translateLegacy('上移')} ${translateLegacy(provider.label)}`" :title="translateLegacy('上移')" :onClick="actions.move.bind(null, provider.id, -1)"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="m4 9 4-4 4 4" /></svg></button>
                <button v-if="isSequential" type="button" :disabled="!active || !isEnabled(provider.id) || order.indexOf(provider.id) === order.length - 1" :aria-label="`${translateLegacy('下移')} ${translateLegacy(provider.label)}`" :title="translateLegacy('下移')" :onClick="actions.move.bind(null, provider.id, 1)"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="m4 7 4 4 4-4" /></svg></button>
                <el-switch :model-value="isEnabled(provider.id)" :disabled="!active || toggleDisabled(provider.id)" :aria-label="`${translateLegacy('启用')} ${translateLegacy(provider.label)}`" :onUpdate:modelValue="actions.toggle.bind(null, provider.id)" />
              </div>
            </div>
            <div class="provider-meta">
              <span v-if="provider.id === 'lindatFree' || provider.id === 'tartuNlpFree'" class="provider-language">{{ t('settings.services.freeWeights.noChinese') }}</span>
              <span v-if="!isSequential && isEnabled(provider.id)" class="provider-allocation">{{ t('settings.services.freeWeights.share') }} <output class="provider-weight" :data-provider-weight="provider.id" :data-weight-status="weightStatus(provider.id)" :aria-label="weightAriaLabel(provider.id)">{{ formatProviderWeight(provider.id) }}</output></span>
            </div>
          </li>
        </ol>
        <ul v-if="failedProviders.length" class="check-failures" :aria-label="t('settings.services.keys.failed')">
          <li v-for="provider in failedProviders" :key="provider.id" :data-provider-error="provider.id"><strong>{{ translateLegacy(provider.label) }}</strong><span>{{ checks?.[provider.id]?.error }}</span></li>
        </ul>
      </section>
      <p class="fallback-footnote">{{ t('settings.services.library.keepOne') }}</p>
      <section v-if="!removedProviders.has('myMemory')" class="provider-settings" :aria-label="t('settings.services.library.memoryEmail')">
        <label class="compact-field"><span>{{ t('settings.services.library.memoryEmail') }}</span><el-input :model-value="myMemoryEmailDraft" :disabled="!active" :onUpdate:modelValue="actions.updateEmail" type="email" :placeholder="translateLegacy('不填写也可以使用')" :aria-label="t('settings.services.library.memoryEmail')" :aria-invalid="myMemoryEmailInvalid" :onChange="actions.commitEmail" /></label>
        <p v-if="myMemoryEmailInvalid" class="provider-note" role="status">{{ translateLegacy('请输入有效邮箱，或留空') }}</p>
        <p>{{ translateLegacy('提供邮箱后可提升额度；邮箱会随请求发送给 MyMemory') }} <a href="https://mymemory.translated.net/doc/usagelimits.php" target="_blank" rel="noreferrer">{{ translateLegacy('官方额度说明') }}</a></p>
      </section>
      </SettingsGroup>
    </template>
    <template v-if="advanced">
      <div class="timeout-field">
        <div class="timeout-label"><strong>{{ t('settings.services.waitTimeout') }}</strong><FieldHelp :content="t('settings.services.freeWeights.timeoutHelp')" /></div>
        <el-input-number :model-value="config.freeTranslationTimeoutMs / 1000" :min="1" :max="15" :step="1" :controls="false" :aria-label="t('settings.services.waitTimeout')" :disabled="!active" :onUpdate:modelValue="actions.setDuration" />
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, toRef, watch } from 'vue'
import browser from 'webextension-polyfill'
import {browserCapabilities} from '@/src/platform/browser/capabilities'
import {readFreePoolAccess, requestFreeProviderAccess, subscribeFreeProviderAccessChanges, type FreePoolAccess} from '@/src/platform/browser/freeProviderPermissions'
import type { Config } from '@/src/core/config/model'
import { FREE_TRANSLATION_PROVIDERS, normalizeFreeTranslationMode, normalizeFreeTranslationOrder, normalizeMyMemoryEmail, type FreeTranslationProviderId } from '@/src/core/config/freeTranslation'
import {
  calculateFreeTranslationWeightSnapshot,
  FREE_TRANSLATION_WEIGHT_REFRESH_INTERVAL_MS,
  FREE_TRANSLATION_WEIGHTS_MESSAGE_TYPE,
  type FreeTranslationWeightSnapshot,
  type FreeTranslationWeightsResponse,
} from '@/src/services/translation/freeWeights'
import {useSettingsActionContext} from '../../model/useSettingsActionContext'
import {waitForSettingsTask} from '../../model/taskWait'
import { useUiI18n } from '@/src/ui/i18n'
import ServiceIcon from '@/src/ui/components/ServiceIcon.vue'
import ServiceNatureBadge from './ServiceNatureBadge.vue'
import FieldHelp from '../components/FieldHelp.vue'
import SettingsGroup from '../components/SettingsGroup.vue'
import type { FreeTranslationChecks } from './freeTranslationChecks'

type FreeTranslationMode = 'balanced' | 'sequential'
type FreeTranslationConfig = Config & {freeTranslationMode: FreeTranslationMode}
const props = withDefaults(defineProps<{config: Config; active?: boolean; advanced?: boolean; checks?: FreeTranslationChecks}>(), {active: true})
const advanced = computed(() => props.advanced === true)
const config = toRef(props, 'config')
const freeConfig = computed(() => config.value as FreeTranslationConfig)
const { t, translateLegacy } = useUiI18n()
const {active, capture, revision} = useSettingsActionContext(() => props.active, () => [props.config, props.advanced])
const myMemoryEmailDraft = ref(config.value.myMemoryEmail)
const myMemoryEmailInvalid = computed(() => Boolean(myMemoryEmailDraft.value.trim() && !normalizeMyMemoryEmail(myMemoryEmailDraft.value)))
watch(() => [config.value, config.value.myMemoryEmail, revision.value], () => {myMemoryEmailDraft.value = config.value.myMemoryEmail}, {flush: 'sync'})
function commitMyMemoryEmail(): void { if (active.value && !advanced.value && !myMemoryEmailInvalid.value) config.value.myMemoryEmail = normalizeMyMemoryEmail(myMemoryEmailDraft.value) }
const mode = computed<FreeTranslationMode>(() => normalizeFreeTranslationMode(freeConfig.value.freeTranslationMode) as FreeTranslationMode)
const isSequential = computed(() => mode.value === 'sequential')
const removedProviders = computed(() => new Set(config.value.disabledTranslationServices))
const savedOrder = computed(() => normalizeFreeTranslationOrder(config.value.freeTranslationOrder))
const order = computed(() => savedOrder.value.filter(id => !removedProviders.value.has(id)))
const availableProviders = computed(() => FREE_TRANSLATION_PROVIDERS.filter(provider => !removedProviders.value.has(provider.id)))
const providers = computed(() => isSequential.value ? [
  ...order.value.flatMap(id => availableProviders.value.filter(provider => provider.id === id)),
  ...availableProviders.value.filter(provider => !order.value.includes(provider.id)),
] : availableProviders.value)
const failedProviders = computed(() => providers.value.filter(provider => props.checks?.[provider.id]?.status === 'error' && props.checks[provider.id]?.error))
const providerSummary = computed(() => {
  const states = providers.value.map(provider => props.checks?.[provider.id]?.status)
  const enabled = t('settings.services.freeWeights.enabledCount', {count: order.value.length})
  if (states.some(status => status === 'checking' || status === 'queued')) return `${enabled} · ${t('settings.services.keys.checking')}`
  const passed = states.filter(status => status === 'success').length, failed = states.filter(status => status === 'error').length
  return passed || failed ? `${enabled} · ${t('settings.services.keys.summary', {passed, failed})}` : enabled
})
const weightSnapshot = ref<FreeTranslationWeightSnapshot | null>(null)
const localWeightSnapshot = computed(() => calculateFreeTranslationWeightSnapshot(safariPermissions ? order.value.filter(providerGranted) : order.value))
const displayedWeightSnapshot = computed(() => weightSnapshot.value || localWeightSnapshot.value)
const weightByProvider = computed(() => new Map(displayedWeightSnapshot.value.entries.map(entry => [entry.providerId, entry])))
const refreshMinutes = Math.round(FREE_TRANSLATION_WEIGHT_REFRESH_INTERVAL_MS / 60_000)
let weightRefreshTimer: ReturnType<typeof setInterval> | undefined
let weightRequestGeneration = 0
const mounted = ref(false)
const safariPermissions = browserCapabilities.browser === 'safari'
const permissionAccess = ref<FreePoolAccess | null>(null), permissionLoading = ref(false), permissionError = ref<'' | 'safari.freePool.error' | 'safari.freePool.requestDenied'>(''), grantingProvider = ref<string | null>(null)
let permissionGeneration = 0
let permissionReadController: AbortController | undefined
let permissionRefreshQueued = false
let stopPermissionEvents: (() => void) | undefined
const providerGranted = (id: string) => permissionAccess.value?.grantedIds.some(value => value === id) === true
const permissionSummary = computed(() => permissionLoading.value || grantingProvider.value ? t('safari.freePool.loading')
  : permissionError.value ? t(permissionError.value) : t('safari.freePool.availableCount', {count: order.value.filter(providerGranted).length, total: order.value.length}))
// 全部已启用线路均已授权且无异常时隐藏 Safari 专属提示，保持与其他浏览器一致。
const safariPermissionBannerVisible = computed(() => safariPermissions && (
  Boolean(permissionError.value)
  || (permissionAccess.value !== null && order.value.some(id => !providerGranted(id)))
))
function refreshPermissionAccess(clearError = true): void {
  const generation = ++permissionGeneration, current = capture()
  permissionReadController?.abort();permissionReadController = undefined
  permissionAccess.value = null;if (clearError) permissionError.value = '';grantingProvider.value = null;permissionRefreshQueued = false
  permissionLoading.value = safariPermissions && mounted.value && active.value && !advanced.value
  if (!permissionLoading.value) return
  const controller = new AbortController();permissionReadController = controller
  void waitForSettingsTask(readFreePoolAccess(FREE_TRANSLATION_PROVIDERS.map(item => item.id), {signal: controller.signal}), controller.signal, 10_000, t('safari.freePool.error')).then(access => {
    if (current() && generation === permissionGeneration) permissionAccess.value = access
  }).catch(() => {if (current() && generation === permissionGeneration) permissionError.value = 'safari.freePool.error'})
    .finally(() => {if (generation === permissionGeneration) permissionLoading.value = false})
}
watch(() => [mounted.value, active.value, advanced.value, revision.value, order.value.join('\0')], () => refreshPermissionAccess(), {flush: 'sync', immediate: true})
function permissionAccessChanged(change: 'added' | 'removed' = 'added'): void {
  // 自己的授权弹窗会触发 added/focus；先由同次点击复核并完成，再合并刷新。
  if (change === 'added' && grantingProvider.value) {permissionRefreshQueued = true;return}
  refreshPermissionAccess()
}
function permissionPageVisible(): void {if (document.visibilityState === 'visible') permissionAccessChanged()}
function allowProvider(id: string): Promise<void> | void {
  if (!safariPermissions || !active.value || advanced.value || !isEnabled(id) || providerGranted(id) || permissionLoading.value || grantingProvider.value || !permissionAccess.value) return
  const provider = FREE_TRANSLATION_PROVIDERS.find(item => item.id === id)
  if (!provider) return
  const generation = permissionGeneration, current = capture()
  let request: Promise<boolean>
  grantingProvider.value = id;permissionError.value = ''
  try {request = requestFreeProviderAccess(provider.id)} catch {
    if (current() && generation === permissionGeneration) {permissionError.value = 'safari.freePool.error';grantingProvider.value = null}
    return
  }
  return (async () => {
    try {
      const granted = await request
      if (!current() || generation !== permissionGeneration) return
      if (!granted) {permissionError.value = 'safari.freePool.requestDenied';return}
      const access = await waitForSettingsTask(readFreePoolAccess(FREE_TRANSLATION_PROVIDERS.map(item => item.id), {signal: permissionReadController!.signal}), permissionReadController!.signal, 10_000, t('safari.freePool.error'))
      if (!current() || generation !== permissionGeneration) return
      permissionAccess.value = access
      if (!access.grantedIds.includes(provider.id)) permissionError.value = 'safari.freePool.requestDenied'
      restartWeightRefresh()
    } catch {if (current() && generation === permissionGeneration) permissionError.value = 'safari.freePool.error'}
    finally {if (generation === permissionGeneration) {
      grantingProvider.value = null
      if (permissionRefreshQueued) refreshPermissionAccess(false)
    }}
  })()
}
const canReadWeights = computed(() => mounted.value && active.value && !advanced.value && mode.value === 'balanced'
  && (!safariPermissions || permissionAccess.value !== null))
let weightRequest: {controller: AbortController; promise: Promise<void>} | undefined

function providerWeight(providerId: string): number {
  if (!isEnabled(providerId) || (safariPermissions && !providerGranted(providerId))) return 0
  return weightByProvider.value.get(providerId)?.weight ?? 0
}
function formatPercentage(value: number): string { return `${Number.isFinite(value) ? value.toFixed(1) : '0.0'}%` }
function formatProviderWeight(providerId: string): string { return formatPercentage(providerWeight(providerId)) }
function weightStatus(providerId: string): string {
  if (!isEnabled(providerId) || (safariPermissions && !providerGranted(providerId))) return 'disabled'
  const status = weightByProvider.value.get(providerId)?.status
  return status && status !== 'disabled' ? status : 'ready'
}
function providerState(providerId: FreeTranslationProviderId): string {
  if (safariPermissions && !providerGranted(providerId)) return 'permission'
  const check = props.checks?.[providerId]
  if (check && check.status !== 'idle') return check.status
  const health = weightStatus(providerId)
  return health === 'cooling' || health === 'recovering' ? health : 'idle'
}
function providerStateLabel(providerId: FreeTranslationProviderId): string {
  const state = providerState(providerId)
  if (state === 'permission') return t('safari.freePool.permissionState')
  if (state === 'success') return translateLegacy('连接正常')
  if (state === 'error') return translateLegacy('连接失败')
  if (state === 'cooling' || state === 'recovering') return t(`settings.services.freeWeights.state.${state}`)
  return t(`settings.services.keys.${state === 'idle' ? 'unchecked' : state}`)
}
function providerDuration(providerId: FreeTranslationProviderId): number | undefined {
  if (safariPermissions && !providerGranted(providerId)) return undefined
  const check = props.checks?.[providerId]
  if (check?.status !== 'success' && check?.status !== 'error') return undefined
  const duration = check.durationMs
  return typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? Math.round(duration) : undefined
}
function providerStateTitle(providerId: FreeTranslationProviderId): string {
  if (safariPermissions && !providerGranted(providerId)) return t('safari.freePool.permissionState')
  const check = props.checks?.[providerId]
  const duration = providerDuration(providerId)
  const testPair = providerId === 'lindatFree' ? 'en → fr'
    : providerId === 'tartuNlpFree' ? 'en → de'
      : providerId === 'miraiFree' ? 'en → ja' : 'en → zh-Hans'
  return [check?.error || providerStateLabel(providerId), testPair, duration === undefined ? '' : `${duration} ms`].filter(Boolean).join(' · ')
}
function weightAriaLabel(providerId: string): string {
  return t('settings.services.freeWeights.aria', {
    service: translateLegacy(FREE_TRANSLATION_PROVIDERS.find(provider => provider.id === providerId)?.label || providerId),
    weight: formatPercentage(providerWeight(providerId)),
  })
}
function isCurrentSnapshot(value: unknown): value is FreeTranslationWeightSnapshot {
  if (!value || typeof value !== 'object') return false
  const snapshot = value as FreeTranslationWeightSnapshot
  if (![0, 100].includes(snapshot.total) || !Number.isFinite(snapshot.observedAt) || !Array.isArray(snapshot.entries)
    || snapshot.entries.length !== FREE_TRANSLATION_PROVIDERS.length) return false
  const ids = new Set<string>(), enabled = new Set(safariPermissions ? order.value.filter(providerGranted) : order.value)
  let total = 0
  for (const entry of snapshot.entries) {
    if (!entry || !FREE_TRANSLATION_PROVIDERS.some(provider => provider.id === entry.providerId) || ids.has(entry.providerId)
      || !['disabled', 'ready', 'cooling', 'recovering'].includes(entry.status) || !Number.isFinite(entry.weight)
      || entry.weight < 0 || entry.weight > 100 || (entry.status === 'disabled') === enabled.has(entry.providerId)
      || ((entry.status === 'disabled' || entry.status === 'cooling') && entry.weight !== 0)) return false
    ids.add(entry.providerId);total += entry.weight
  }
  return Math.abs(total - snapshot.total) < 0.11
}
function refreshWeights(): Promise<void> {
  if (!canReadWeights.value) return Promise.resolve()
  if (weightRequest) return weightRequest.promise
  const generation = weightRequestGeneration, current = capture()
  const operation = {controller: new AbortController(), promise: Promise.resolve()}
  weightRequest = operation
  operation.promise = (async () => {
    try {
      const response = await waitForSettingsTask(browser.runtime.sendMessage({type: FREE_TRANSLATION_WEIGHTS_MESSAGE_TYPE}) as Promise<FreeTranslationWeightsResponse | undefined>, operation.controller.signal, 10_000, 'Settings task timed out')
      if (current() && generation === weightRequestGeneration && canReadWeights.value) {
        weightSnapshot.value = response?.success === true && isCurrentSnapshot(response.snapshot) ? response.snapshot : null
      }
    } catch {
      if (current() && generation === weightRequestGeneration) weightSnapshot.value = null
    } finally {
      if (weightRequest === operation) weightRequest = undefined
    }
  })()
  return operation.promise
}
function restartWeightRefresh(): void {
  const generation = ++weightRequestGeneration
  weightRequest?.controller.abort();weightRequest = undefined;weightSnapshot.value = null
  if (weightRefreshTimer !== undefined) clearInterval(weightRefreshTimer)
  weightRefreshTimer = undefined
  if (!canReadWeights.value) return
  weightRefreshTimer = setInterval(() => {void refreshWeights()}, FREE_TRANSLATION_WEIGHT_REFRESH_INTERVAL_MS)
  // 配置保存和目录重排可能在同一轮连续发生；只读取最终所属状态。
  void nextTick(() => {if (generation === weightRequestGeneration && canReadWeights.value) void refreshWeights()})
}
function setMode(value: FreeTranslationMode): void { if (active.value && !advanced.value && (value === 'balanced' || value === 'sequential')) freeConfig.value.freeTranslationMode = value }
function isEnabled(id: string): boolean { return order.value.includes(id) }
function toggleDisabled(id: string): boolean { return isEnabled(id) && order.value.length === 1 }
function toggle(id: string, enabled: boolean): void {
  if (!active.value || advanced.value || typeof enabled !== 'boolean' || !availableProviders.value.some(provider => provider.id === id) || enabled === isEnabled(id) || toggleDisabled(id)) return
  config.value.freeTranslationOrder = enabled ? [...savedOrder.value, id] : savedOrder.value.filter(value => value !== id)
}
function move(id: string, direction: -1 | 1): void {
  if (!active.value || advanced.value || !isSequential.value || (direction !== -1 && direction !== 1)) return
  const current = order.value.indexOf(id), next = current + direction
  if (current < 0 || next < 0 || next >= order.value.length) return
  const reordered = [...savedOrder.value]
  const currentSlot = reordered.indexOf(id), nextSlot = reordered.indexOf(order.value[next]);
  [reordered[currentSlot], reordered[nextSlot]] = [reordered[nextSlot], reordered[currentSlot]]
  config.value.freeTranslationOrder = reordered
}
function setDuration(seconds: number | undefined): void { if (active.value && advanced.value && typeof seconds === 'number' && Number.isFinite(seconds)) config.value.freeTranslationTimeoutMs = Math.round(Math.min(15, Math.max(1, seconds)) * 1000) }
const actions = computed(() => {
  const current = capture()
  return {
    setMode: (value: FreeTranslationMode) => {if (current()) setMode(value)},
    toggle: (id: string, value: boolean) => {if (current()) toggle(id, value)},
    allow: (id: string) => {if (current()) return allowProvider(id)},
    move: (id: string, direction: -1 | 1) => {if (current()) move(id, direction)},
    setDuration: (value: number | undefined) => {if (current()) setDuration(value)},
    updateEmail: (value: string) => {if (current() && !advanced.value && typeof value === 'string') myMemoryEmailDraft.value = value},
    commitEmail: () => {if (current()) commitMyMemoryEmail()},
  }
})
watch(() => [canReadWeights.value, config.value, order.value.join('\0'), config.value.myMemoryEmail], restartWeightRefresh, {flush: 'sync', immediate: true})
onMounted(() => {
  mounted.value = true
  if (!safariPermissions) return
  stopPermissionEvents = subscribeFreeProviderAccessChanges(permissionAccessChanged)
  window.addEventListener('focus', permissionPageFocused)
  document.addEventListener('visibilitychange', permissionPageVisible)
})
function permissionPageFocused(): void {permissionAccessChanged()}
onBeforeUnmount(() => {
  mounted.value = false
  stopPermissionEvents?.()
  window.removeEventListener('focus', permissionPageFocused)
  document.removeEventListener('visibilitychange', permissionPageVisible)
})
</script>

<style scoped>
.timeout-field { display: grid; grid-template-columns: 140px minmax(0, 1fr); align-items: center; gap: 16px; padding: 12px 0; border-bottom: 1px solid var(--line); }
.timeout-label { display: flex; align-items: center; gap: 4px; min-width: 0; }
.timeout-label strong { font-size: 13px; font-weight: 550; }
.timeout-field :deep(.el-input-number) { width: 120px; }
@container (max-width: 600px) { .timeout-field { grid-template-columns: 1fr; gap: 8px; } }

.free-translation-settings { container-type: inline-size; color: var(--el-text-color-primary); font-size: 12px; }
.fallback-footnote, .mode-help { margin: 10px 0; color: var(--el-text-color-secondary); line-height: 1.55; }
.mode-picker { max-width: 420px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; margin: 10px 0 3px; }
.mode-option { display: flex; align-items: center; gap: 6px; min-height: 32px; padding: 5px 10px; border: 1px solid var(--el-border-color); border-radius: 8px; background: var(--el-fill-color-blank); line-height: 1.35; cursor: pointer; }
.mode-option.is-selected { border-color: var(--el-color-primary); color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
.mode-option input { margin: 0; accent-color: var(--el-color-primary); }
.mode-help { margin-top: 7px; }
.service-unavailable { color: var(--el-color-warning-dark-2); line-height: 1.6; }
.free-provider-details { margin-top: 16px; }
.free-provider-details :deep(.settings-card-heading h2) { font-size: 14px; font-weight: 600; line-height: 1.45; }
.free-provider-details :deep(.settings-group-body) { padding: 0 18px 16px; }
.free-provider-status { max-width: 100%; margin-inline-start: auto; color: var(--muted); font-size: 12px; font-weight: 500; line-height: 1.5; text-align: end; overflow-wrap: anywhere; }
.free-provider-status.is-warning { color: var(--fr-warning); }
.provider-section { margin-top: 14px; }
.routing-summary { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; margin-bottom: 9px; color: var(--el-text-color-secondary); font-size: 11px; line-height: 1.5; }
.allocation-total { white-space: nowrap; }
.fallback-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); align-items: start; gap: 7px; margin: 0; padding: 0; list-style: none; }
.fallback-list.is-sequential { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.fallback-list > li { box-sizing: border-box; display: flex; flex-direction: column; justify-content: space-between; gap: 5px; min-height: 88px; min-width: 0; padding: 10px 12px; border: 1px solid var(--line, var(--el-border-color-lighter)); border-radius: var(--fr-radius-md, 10px); background: var(--surface, var(--el-fill-color-blank)); }
.fallback-list > li.is-disabled { background: var(--surface-soft, var(--el-fill-color-extra-light)); }
.provider-row { display: flex; align-items: center; gap: 8px; }
.provider-position { width: 14px; flex: none; color: var(--muted, var(--el-text-color-secondary)); font-variant-numeric: tabular-nums; }
.provider-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 5px; }
.provider-name { display: flex; align-items: center; flex-wrap: wrap; gap: 3px 6px; min-width: 0; }
.provider-copy strong { min-width: 0; overflow: hidden; font-size: var(--fr-text-sm, 12px); text-overflow: ellipsis; white-space: nowrap; }
.provider-result { display: flex; align-items: center; gap: 4px 8px; min-height: 19px; }
.provider-state { padding: 2px 6px; border-radius: var(--fr-radius-xs, 6px); color: var(--muted, var(--el-text-color-secondary)); background: var(--surface-soft, var(--el-fill-color-light)); font-size: var(--fr-text-xs, 11px); white-space: nowrap; }
.provider-state.is-success { color: var(--fr-success); background: var(--fr-success-soft); }
.provider-state.is-error { color: var(--fr-danger); background: var(--fr-danger-soft); }
.provider-state.is-checking { color: var(--brand-strong); background: var(--brand-soft); }
.provider-state.is-cooling, .provider-state.is-recovering { color: var(--fr-warning); background: var(--fr-warning-soft); }
.provider-duration { color: var(--ink, var(--el-text-color-regular)); font-size: var(--fr-text-xs, 11px); font-variant-numeric: tabular-nums; white-space: nowrap; }
.provider-meta { display: flex; align-items: center; justify-content: space-between; gap: 5px 8px; min-height: 16px; margin-left: 28px; color: var(--muted, var(--el-text-color-secondary)); font-size: var(--fr-text-xs, 11px); }
.provider-language { overflow: hidden; min-width: 0; text-overflow: ellipsis; white-space: nowrap; }
.provider-allocation { flex: none; margin-left: auto; white-space: nowrap; }
.provider-weight { color: var(--el-text-color-regular); font-variant-numeric: tabular-nums; }
.provider-actions { display: flex; flex: none; align-items: center; gap: 5px; }
.provider-actions button { width: 24px; height: 26px; padding: 0; border: 1px solid var(--el-border-color); border-radius: 7px; color: var(--el-text-color-regular); background: var(--el-fill-color-blank); cursor: pointer; }
.provider-actions button svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; vertical-align: middle; }
.provider-actions button:disabled { opacity: .35; cursor: default; }
.provider-actions button.provider-permission { width: auto; min-width: 44px; min-height: 44px; height: auto; padding: 5px 8px; font: inherit; white-space: normal; }
.fallback-list > li:has(.provider-permission) { height: auto; min-height: 88px; }
.provider-row:has(.provider-permission) { flex-wrap: wrap; }
.provider-row:has(.provider-permission) .provider-actions { flex-basis: 100%; flex-wrap: wrap; justify-content: flex-end; }
.provider-row:has(.provider-permission) .provider-permission { flex: 1; }
.check-failures { display: grid; gap: 7px; margin: 10px 0 0; padding: 9px 12px; list-style: none; border-left: 2px solid var(--el-color-danger-light-5); background: var(--el-fill-color-light); color: var(--el-color-danger); font-size: 11px; line-height: 1.6; }
.check-failures li { display: flex; flex-wrap: wrap; gap: 0 10px; }
.check-failures strong { flex: none; font-weight: 600; }
.check-failures span { min-width: 0; flex: 1 1 180px; overflow-wrap: anywhere; }
.provider-settings { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--el-border-color-lighter); }
.provider-settings p { margin: 6px 0 0; line-height: 1.5; font-size: 11px; color: var(--el-text-color-secondary); }
.provider-settings .provider-note { color: var(--el-color-warning-dark-2); }
.provider-settings a { color: var(--el-color-primary); }
.compact-field { display: flex; align-items: center; justify-content: space-between; gap: 14px; margin-top: 12px; }
.provider-settings .compact-field { margin-top: 0; }
.compact-field :deep(.el-input), .compact-field :deep(.el-input-number) { width: min(100%, 260px); max-width: 260px; }
.recovery-copy { margin: 8px 0 0; color: var(--el-text-color-secondary); line-height: 1.5; }
.mode-option:focus-within, .provider-actions button:focus-visible, .provider-copy strong:focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
@container (min-width: 900px) { .fallback-list { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
@container (max-width: 650px) { .fallback-list.is-sequential { grid-template-columns: 1fr; } }
@media (max-width: 700px) {
  .compact-field { flex-wrap: wrap; gap: 7px; }
  .compact-field :deep(.el-input), .compact-field :deep(.el-input-number) { width: 100%; max-width: none; }
}
</style>
