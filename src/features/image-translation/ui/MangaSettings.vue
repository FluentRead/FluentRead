<!--
 * @file src/features/image-translation/ui/MangaSettings.vue
 * 文件职责：以分层方式组织网页图片翻译、漫画连续翻译、圈选区域及按需展开的 PaddleOCR 本地识别资源与支持网站列表。
 * 主要内容：关闭网页图片或漫画开关时收起下属配置；统一使用本地 PaddleOCR ONNX 识别模型，将识别后端、本地模型管理与漫画网站目录收进默认折叠的进阶分组，自定义漫画网站规则提供常用图片选择器一键点选预设。
 * 模块边界：编辑父级配置副本，由既有设置持久化负责保存；不调用漫画翻译、不扫描其他网站、不访问会员或章节接口。
 -->
<template>
  <div class="manga-settings" data-testid="manga-settings">
    <SettingsGroup class="image-recognition-settings" data-testid="image-recognition-settings" data-settings-anchor="image" :data-settings-anchor-label="t('网页图片翻译')">
      <FeatureEnableCard :model-value="imageEnabled" :disabled="!available" :title="t('网页图片翻译')" :description="t('悬停图片或右键翻译，随时对照原图。')" @update:model-value="emit('update:imageEnabled', $event)" />
      <template v-if="imageEnabled">
        <SettingsItem :label="ocrText('engineLabel')" :description="activeEngineOption.description" :disabled="!available || engineSaving">
          <div class="manga-engine-control">
            <UiSelect
              :model-value="selectedEngine"
              :disabled="!available || engineSaving"
              :aria-label="ocrText('engineLabel')"
              @update:model-value="selectEngine($event)"
            >
              <el-option v-for="option in engineOptions" :key="option.value" :value="option.value" :label="option.label" />
            </UiSelect>
            <div v-if="selectedEngine !== 'paddle'" class="manga-vision-status" :data-capability="visionCapability" role="note" data-testid="manga-vision-status">
              <p class="manga-vision-readiness">{{ visionReadinessText }}</p>
              <p class="manga-vision-notice">{{ ocrText('visionPrivacyCostNotice') }}</p>
            </div>
            <p v-if="engineError" role="alert" class="manga-settings-error manga-engine-error">{{ engineError }}</p>
          </div>
        </SettingsItem>
        <SettingsItem :label="t('image.hover')" :description="t('鼠标停在图片上时显示翻译入口')" :disabled="!available">
          <el-switch v-model="settings.imageTranslationHoverEnabled" :disabled="!available" :aria-label="t('image.hover')" />
        </SettingsItem>
      </template>
    </SettingsGroup>

    <SettingsGroup data-settings-anchor="manga" :data-settings-anchor-label="t('漫画连续翻译')">
      <FeatureEnableCard v-model="settings.imageTranslationMangaEnabled" :disabled="!available" :title="t('漫画连续翻译')" :description="t('开启后随滚动自动翻译新页面，可随时切回原图')" />
      <template v-if="settings.imageTranslationMangaEnabled">
        <SettingsItem v-if="!imageEnabled" :label="ocrText('engineLabel')" :description="`${activeEngineOption.description} ${ocrText('mangaEngineNotice')}`" :disabled="!available || engineSaving" data-testid="manga-only-ocr-engine-item">
          <div class="manga-engine-control">
            <UiSelect
              :model-value="selectedEngine"
              :disabled="!available || engineSaving"
              :aria-label="ocrText('engineLabel')"
              @update:model-value="selectEngine($event)"
            >
              <el-option v-for="option in engineOptions" :key="option.value" :value="option.value" :label="option.label" />
            </UiSelect>
            <div v-if="selectedEngine !== 'paddle'" class="manga-vision-status" :data-capability="visionCapability" role="note" data-testid="manga-vision-status">
              <p class="manga-vision-readiness">{{ visionReadinessText }}</p>
              <p class="manga-vision-notice">{{ ocrText('visionPrivacyCostNotice') }}</p>
            </div>
            <p v-if="engineError" role="alert" class="manga-settings-error manga-engine-error">{{ engineError }}</p>
          </div>
        </SettingsItem>
        <SettingsItem :label="t('提前翻译后续页面')" :description="t('当前页优先，只提前处理已加载的图片')">
          <UiSelect v-model="settings.imageTranslationMangaPrefetchPages" :disabled="!available" :aria-label="t('提前翻译后续页面')">
            <el-option :value="0" :label="t('只翻译当前页面')" />
            <el-option v-for="count in 5" :key="count" :value="count" :label="`${count} ${t('张图片')}`" />
          </UiSelect>
        </SettingsItem>
        <SettingsItem :label="t('独立漫画按钮')" :description="t('隐藏悬浮球时显示独立漫画按钮')" :disabled="!available">
          <el-switch v-model="settings.imageTranslationMangaPromptEnabled" :disabled="!available" :aria-label="t('独立漫画按钮')" />
        </SettingsItem>
        <SettingsItem :label="t('快速缓存图片数量')" :description="t(settings.useCache ? '最近页面直接显示，返回时自动恢复' : '翻译缓存已关闭；开启高级与隐私中的翻译缓存后可调整')" :disabled="!available || !settings.useCache">
          <UiSelect v-model="settings.imageTranslationMangaCachePages" :disabled="!available || !settings.useCache" :aria-label="t('快速缓存图片数量')">
            <el-option v-for="count in 24" :key="count" :value="count" :label="`${count} ${t('张图片')}`" />
          </UiSelect>
        </SettingsItem>
      </template>
    </SettingsGroup>

    <slot />

    <SettingsDisclosure v-if="available" :title="message('settings.image.resourcesTitle')" status="PaddleOCR" data-settings-anchor="resources" :data-settings-anchor-label="t('识别资源')">
      <SettingsItem :label="t('本地处理后端')" :description="t('浏览器卡顿时可选 CPU（WASM），下次处理生效')">
        <UiSelect v-model="settings.imageTranslationInferenceBackend" :disabled="!available" :aria-label="t('本地处理后端')">
          <el-option value="auto" :label="t('自动')" />
          <el-option value="cpu" :label="t('CPU（WASM）')" />
        </UiSelect>
      </SettingsItem>
      <div class="manga-resource-body">
        <MangaModelSettings embedded :show-inpainting="settings.imageTranslationMangaEnabled" />
      </div>
    </SettingsDisclosure>

    <SettingsDisclosure :title="message('settings.image.sitesTitle')" :status="`${MANGA_SITE_CATALOG.length}`" data-settings-anchor="sites" :data-settings-anchor-label="t('支持的网站')">
      <div class="manga-sites">
        <p>{{ t('正文图片自动检测；画布或分片阅读页可圈选翻译。部分网站可能停服、限制访问或要求登录。') }}</p>
        <label class="manga-site-search">{{ t('搜索网站名称或域名') }}<input v-model="siteSearch" type="search" :aria-label="t('搜索网站名称或域名')" /></label>
        <small data-i18n-ignore>{{ filteredSites.length }} / {{ MANGA_SITE_CATALOG.length }}</small>
        <div class="manga-site-list">
          <div v-for="site in filteredSites" :key="site.name" class="manga-site"><span><strong data-i18n-ignore>{{ site.name }}</strong><small data-i18n-ignore>{{ site.hosts.join(' · ') || t('域名待确认') }}</small></span><span class="manga-site-badge">{{ siteBadge(site) }}</span></div>
          <p v-if="filteredSites.length === 0">{{ t('没有匹配的网站') }}</p>
        </div>
        <details class="manga-custom-sites-details"><summary>{{ t('添加其他漫画网站') }}</summary>
          <p>{{ t('仅翻译阅读页中可访问的图片，可按网站结构调整图片选择器，不会绕过登录或付费限制') }}</p>
          <div v-for="(rule, index) in settings.imageTranslationMangaSites" :key="`${rule.hostname}${rule.pathPrefix}`" class="manga-custom-site"><span data-i18n-ignore>{{ rule.hostname }}{{ rule.pathPrefix }}<small>{{ rule.selector }}</small></span><button type="button" :aria-label="`${t('删除网站')} ${rule.hostname}`" @click="settings.imageTranslationMangaSites.splice(index, 1)">{{ t('删除') }}</button></div>
          <form @submit.prevent="addSite">
            <label>{{ t('阅读页或阅读路径') }}<input v-model="url" type="url" required placeholder="https://example.com/chapter/" :aria-label="t('阅读页或阅读路径')" /></label>
            <label>{{ t('漫画图片选择器') }}<input v-model="selector" required placeholder="main img, article img" :aria-label="t('漫画图片选择器')" /></label>
            <div class="manga-selector-presets" role="group" :aria-label="t('常用选择器')">
              <button v-for="preset in selectorPresets" :key="preset" type="button" class="manga-selector-chip" :aria-pressed="selector.trim() === preset" @click="selector = preset">{{ preset }}</button>
            </div>
            <p v-if="error" role="alert" class="manga-settings-error" data-i18n-ignore>{{ t(error) }}</p><button type="submit">{{ t('添加网站') }}</button>
          </form>
        </details>
      </div>
    </SettingsDisclosure>
  </div>
</template>
<script setup lang="ts">
import {computed, onBeforeUnmount, onMounted, ref} from 'vue';
import browser from 'webextension-polyfill';
import type {Config} from '@/src/core/config/model';
import {serviceOptions} from '@/src/core/config/catalog/options';
import {getCustomOpenAIProviderLabel, isCustomOpenAIProviderId} from '@/src/core/config/customOpenAI';
import {getFeatureModelById} from '@/src/core/config/featureServices';
import {resolveModelVisionCapability} from '@/src/core/config/vision';
import {createMangaSiteRule, normalizeMangaSiteRules} from '@/src/core/config/manga';
import {MANGA_SITE_CATALOG} from '@/src/core/config/mangaSiteCatalog';
import {MANGA_AREA_READER_HOSTS, MANGA_CANVAS_READER_HOSTS, MANGA_BACKGROUND_READER_HOSTS} from '@/src/core/config/mangaReaderProfiles';
import {translateImageOcrMessage, type ImageOcrMessageKey} from '@/src/core/i18n/messages/image-ocr';
import {config as runtimeConfig, requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import {useUiI18n} from '@/src/ui/i18n';
import UiSelect from '@/src/ui/components/UiSelect.vue';
import {SettingsGroup, SettingsDisclosure, SettingsItem} from '@/src/features/settings/public';
import FeatureEnableCard from '@/src/ui/components/FeatureEnableCard.vue';
import MangaModelSettings from './MangaModelSettings.vue';

type OcrEngineTier = 'paddle' | 'hybrid' | 'vision';

const props = defineProps<{settings: Config; imageEnabled: boolean; available: boolean}>();
const emit = defineEmits<{'update:imageEnabled': [enabled: boolean]}>();
const {t: message, translateLegacy, language: uiLanguage} = useUiI18n();
const t = (source: string) => /^(image|area)\./.test(source) ? message(source) : translateLegacy(source);
const ocrText = (key: ImageOcrMessageKey) => translateImageOcrMessage(uiLanguage?.value, key);
const resolveOcrEngineTier = (value: unknown): OcrEngineTier =>
  value === 'paddle' || value === 'hybrid' || value === 'vision' ? value : 'hybrid';
const selectedEngine = ref<OcrEngineTier>(resolveOcrEngineTier(runtimeConfig.imageTranslationOcrEngine));
const engineSaving = ref(false);
const engineError = ref('');
const engineOptions = computed<Array<{value: OcrEngineTier; label: string; description: string}>>(() => [
  {value: 'paddle', label: ocrText('engineOptionPaddle'), description: ocrText('engineOptionPaddleDesc')},
  {value: 'hybrid', label: ocrText('engineOptionHybrid'), description: ocrText('engineOptionHybridDesc')},
  {value: 'vision', label: ocrText('engineOptionVision'), description: ocrText('engineOptionVisionDesc')},
]);
const activeEngineOption = computed(() => engineOptions.value.find(option => option.value === selectedEngine.value) ?? engineOptions.value[1]);
const SERVICE_LABELS = new Map(serviceOptions.map(option => [option.value, option.label]));
const activeVisionService = computed(() => (props.settings.imageTranslationService || props.settings.service || '').trim());
const activeVisionModel = computed(() => {
  const service = activeVisionService.value;
  return service ? getFeatureModelById(props.settings, 'image', service).trim() : '';
});
const activeVisionProviderLabel = computed(() => {
  const service = activeVisionService.value;
  if (!service) return '—';
  if (isCustomOpenAIProviderId(service)) return getCustomOpenAIProviderLabel(props.settings.customOpenAIProviders, service);
  return SERVICE_LABELS.get(service) || service;
});
const visionCapability = computed(() => resolveModelVisionCapability(
  activeVisionService.value,
  activeVisionModel.value,
  props.settings.modelVision,
));
const visionReadinessText = computed(() => {
  const provider = activeVisionProviderLabel.value;
  const model = activeVisionModel.value || ocrText('visionProviderNoModel');
  const key: ImageOcrMessageKey = visionCapability.value === 'supported'
    ? 'visionProviderReady'
    : visionCapability.value === 'unknown'
      ? 'visionProviderUnknown'
      : 'visionProviderUnsupported';
  return ocrText(key).replace('{provider}', provider).replace('{model}', model);
});
let disposed = false;
let stopConfigSubscribe: (() => void) | undefined;
async function selectEngine(nextValue: unknown): Promise<void> {
  const next = resolveOcrEngineTier(nextValue);
  if (disposed || engineSaving.value || next === selectedEngine.value) return;
  engineSaving.value = true;
  engineError.value = '';
  try {
    await requestConfigPatch({imageTranslationOcrEngine: next}, browser.runtime.sendMessage.bind(browser.runtime));
    if (!disposed) {
      const resolved = resolveOcrEngineTier(runtimeConfig.imageTranslationOcrEngine);
      selectedEngine.value = resolved;
      props.settings.imageTranslationOcrEngine = resolved;
    }
  } catch {
    if (!disposed) {
      selectedEngine.value = resolveOcrEngineTier(runtimeConfig.imageTranslationOcrEngine);
      engineError.value = ocrText('engineSaveError');
    }
  } finally {
    if (!disposed) engineSaving.value = false;
  }
}
onMounted(() => {
  stopConfigSubscribe = subscribeConfig((snapshot) => {
    if (!disposed) {
      const resolved = resolveOcrEngineTier(snapshot.imageTranslationOcrEngine);
      selectedEngine.value = resolved;
      props.settings.imageTranslationOcrEngine = resolved;
    }
  });
});
onBeforeUnmount(() => {
  disposed = true;
  stopConfigSubscribe?.();
});
const url = ref(''), selector = ref('main img, article img'), error = ref('');
const selectorPresets = ['main img', 'article img', 'canvas'] as const;
const siteSearch = ref('');
const filteredSites = computed(() => {
  const search = siteSearch.value.trim().toLocaleLowerCase();
  return MANGA_SITE_CATALOG.filter(site => `${site.name} ${site.hosts.join(' ')}`.toLocaleLowerCase().includes(search));
});
function siteBadge({hosts, name}: typeof MANGA_SITE_CATALOG[number]): string {
  if (hosts.length === 0) return t('域名待确认');
  if (hosts.some(host => MANGA_AREA_READER_HOSTS.includes(host))) return t('画布或分片 · 圈选翻译');
  if (hosts.some(host => MANGA_CANVAS_READER_HOSTS.includes(host) || MANGA_BACKGROUND_READER_HOSTS.includes(host))
      || ['Pixiv', 'MANGA Plus by SHUEISHA'].includes(name)) return t('内置适配');
  return t('已登记图片阅读器');
}
function addSite() {
  error.value = '';
  const rule = createMangaSiteRule(url.value, selector.value);
  if (!rule) {error.value = '请输入有效的阅读页地址和图片选择器';return;}
  try {document.createDocumentFragment().querySelector(rule.selector);} catch {error.value = '图片选择器无效，请检查后重试';return;}
  if (props.settings.imageTranslationMangaSites.length >= 20) {error.value = '最多添加 20 个漫画网站规则';return;}
  props.settings.imageTranslationMangaSites = normalizeMangaSiteRules([rule, ...props.settings.imageTranslationMangaSites]);
  url.value = '';
}
</script>
<style scoped>
.manga-settings { display: grid; width: min(100%, 1080px); margin-inline: auto; gap: 20px; }
.manga-settings :deep(.settings-group), .manga-settings :deep(.settings-disclosure) { margin-bottom: 0; }
.manga-engine-control { display: grid; grid-template-columns: minmax(0, 1fr); justify-items: stretch; width: 100%; gap: 6px; min-width: 0; }
.manga-vision-status { display: grid; gap: 3px; padding: 8px 10px; border: 1px solid var(--fr-color-line, var(--line)); border-radius: var(--fr-radius-sm, 8px); background: var(--fr-color-surface-soft, var(--surface-soft, var(--surface))); font-size: var(--fr-text-xs, 11px); line-height: 1.5; }
.manga-vision-status[data-capability="supported"] { border-color: color-mix(in srgb, var(--fr-success, var(--el-color-success)) 35%, var(--fr-color-line, var(--line))); background: color-mix(in srgb, var(--fr-success, var(--el-color-success)) 10%, var(--fr-color-surface, var(--surface))); }
.manga-vision-status[data-capability="unsupported"] { border-color: color-mix(in srgb, var(--fr-danger, var(--el-color-danger)) 35%, var(--fr-color-line, var(--line))); background: color-mix(in srgb, var(--fr-danger, var(--el-color-danger)) 6%, var(--fr-color-surface, var(--surface))); }
.manga-vision-readiness { margin: 0; color: var(--fr-color-ink, var(--ink)); font-weight: 500; overflow-wrap: anywhere; }
.manga-vision-notice { margin: 0; color: var(--fr-color-muted, var(--muted)); }
.manga-engine-error { margin: 0; font-size: var(--fr-text-xs, 11px); line-height: 1.5; }
.manga-resource-body { padding: 16px 20px 20px; border-top: 1px solid var(--fr-color-line, var(--line)); }
.manga-sites { padding: 16px 20px 20px; }
.manga-sites p { font-size: var(--fr-text-sm, 12px); color: var(--fr-color-muted, var(--muted)); line-height: 1.6; margin: 0 0 10px; }
.manga-sites label { display: grid; gap: 6px; font-size: var(--fr-text-base, 13px); color: var(--fr-color-ink, var(--ink)); }
.manga-sites input { width: 100%; min-height: 36px; border: 1px solid var(--fr-color-line, var(--line)); border-radius: var(--fr-radius-sm, 8px); background: var(--fr-color-surface, var(--surface)); color: var(--fr-color-ink, var(--ink)); font: inherit; padding: 6px 10px; box-sizing: border-box; }
.manga-sites small { display: block; color: var(--fr-color-muted, var(--muted)); font-size: var(--fr-text-sm, 12px); }
.manga-site-search { margin: 8px 0 6px; }
.manga-site-list { max-height: 320px; overflow-y: auto; overscroll-behavior: contain; margin-top: 8px; }
.manga-site { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--fr-color-line, var(--line)); }
.manga-site > span:first-child { min-width: 0; overflow-wrap: anywhere; }
.manga-site-badge { flex-shrink: 0; max-width: 45%; font-size: var(--fr-text-sm, 12px); background: var(--fr-color-brand-soft, var(--brand-soft)); color: var(--fr-color-brand-strong, var(--brand-strong)); padding: 3px 8px; border-radius: var(--fr-radius-xs, 6px); text-align: center; }
.manga-custom-sites-details { margin-top: 14px; border-top: 1px solid var(--fr-color-line, var(--line)); }
.manga-custom-sites-details > summary { min-height: 42px; padding: 10px 0; border: 0; border-radius: 0; background: transparent; color: var(--fr-color-ink, var(--ink)); font-size: var(--fr-text-base, 13px); font-weight: 600; }
.manga-custom-sites-details > summary:hover { background: transparent; color: var(--fr-color-brand-strong, var(--brand-strong)); }
.manga-custom-sites-details[open] > summary { margin-bottom: 6px; }
.manga-custom-sites-details form { display: grid; gap: 12px; margin-top: 8px; }
.manga-custom-sites-details button { justify-self: start; font: inherit; cursor: pointer; border: 1px solid var(--fr-color-line, var(--line)); border-radius: var(--fr-radius-sm, 8px); padding: 6px 12px; background: var(--fr-color-surface, var(--surface)); color: var(--fr-color-ink, var(--ink)); font-size: var(--fr-text-sm, 12px); }
.manga-selector-presets { display: flex; flex-wrap: wrap; gap: 6px; }
.manga-custom-sites-details button.manga-selector-chip { padding: 4px 10px; border-radius: var(--fr-radius-full, 9999px); font-size: var(--fr-text-sm, 12px); color: var(--fr-color-muted, var(--muted)); background: var(--fr-color-surface-soft, var(--surface-soft, var(--surface))); }
.manga-custom-sites-details button.manga-selector-chip[aria-pressed="true"] { border-color: var(--fr-color-brand, var(--brand)); color: var(--fr-color-brand-strong, var(--brand-strong)); background: var(--fr-color-brand-soft, var(--brand-soft)); }
.manga-custom-site { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 10px; overflow-wrap: anywhere; font-size: var(--fr-text-base, 13px); }
.manga-settings-error { color: var(--fr-danger, var(--el-color-danger)) !important; }
@media (max-width: 480px) { .manga-resource-body, .manga-sites { padding: 14px 12px; } }
</style>
