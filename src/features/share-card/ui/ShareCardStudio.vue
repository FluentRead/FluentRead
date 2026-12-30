<!--
 * @file src/features/share-card/ui/ShareCardStudio.vue
 * 文件职责：提供划词翻译结果的双语卡片编辑预览与图片导出。
 * 主要内容：让多语言导出操作完整换行，原生模态对话框、品牌色分段选择与开关、八套图片风格、双语编辑及 PNG 复制、保存；固定底栏以等高常驻状态槽和原位忙碌指示呈现本地说明、成功、错误和忙碌反馈，避免点击复制或保存时引发弹窗跳动；外观等待配置水合并跟随外部更新，排队写回共享配置；署名按当前界面语言渲染，同语言资源到达后复用既有重绘与取消机制。
 * 模块边界：组件位于封闭 Shadow UI，不读取网页正文、不调用翻译服务；渲染与导出委托独立适配器，关闭时取消渲染、释放位图与 Blob URL，并使迟到回调失效。
 -->
<template>
  <div class="fr-card-root" :class="{'fr-card-root--dark': isDarkTheme}" @pointerdown.stop @pointerup.stop @click.stop @wheel.stop.passive>
    <dialog ref="dialog" class="fr-card-dialog" :lang="language" aria-labelledby="fr-card-title" @cancel.prevent="close" @close="cleanup" @keydown.stop @pointerdown.stop @click.stop>
      <template v-if="opened">
        <header class="fr-card-header">
          <div class="fr-card-title-row">
            <h2 id="fr-card-title">{{ t('shareCard.create') }}</h2>
            <span v-if="result" class="fr-card-meta">{{ Math.ceil(result.blob.size / 1024) }} KB · PNG</span>
          </div>
          <div class="fr-card-header-actions">
            <button class="fr-card-icon-btn" type="button" :aria-label="t('shareCard.more')" :title="t('shareCard.more')" :aria-expanded="moreOpen ? 'true' : 'false'" :aria-pressed="moreOpen" @click="moreOpen = !moreOpen"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></svg></button>
            <button class="fr-card-close" type="button" :aria-label="t('shareCard.close')" autofocus @click="close"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M6 18 18 6" /></svg></button>
          </div>
        </header>
        <div class="fr-card-body">
        <div class="fr-card-workspace">
          <section class="fr-card-preview" :aria-label="t('shareCard.preview')" :aria-busy="rendering">
            <div class="fr-card-image-wrap">
              <div ref="canvasSlot" class="fr-card-canvas-slot fr-card-sr-only" aria-hidden="true" />
              <div
                class="fr-card-live"
                :class="[
                  `fr-card-live--${activePreviewTheme}`,
                  `is-size-${preferences.fontSize}`,
                  {
                    'is-columns': !flexokiActive && (preferences.theme === 'pearl' || preferences.theme === 'blueprint'),
                    'is-centered': !flexokiActive && (preferences.theme === 'sky' || preferences.theme === 'sunset'),
                    'is-reverse': preferences.translationFirst,
                    'is-square': preferences.format === 'square',
                  }
                ]"
                :style="liveCardStyle"
              >
                <div class="fr-card-live-sheet">
                  <span v-if="flexokiActive || preferences.theme === 'coral' || preferences.theme === 'prism' || preferences.theme === 'linen'" class="fr-card-live-accent" aria-hidden="true" />
                  <div class="fr-card-live-fields">
                    <div class="fr-card-autogrow fr-card-live-original" :data-value="`${excerpt.original || ' '} `">
                      <textarea v-model="excerpt.original" dir="auto" rows="1" spellcheck="false" :aria-label="t('shareCard.original')" :placeholder="t('shareCard.original')" />
                    </div>
                    <span class="fr-card-live-divider" aria-hidden="true" />
                    <div class="fr-card-autogrow fr-card-live-translation" :data-value="`${excerpt.translation || ' '} `">
                      <textarea v-model="excerpt.translation" dir="auto" rows="1" spellcheck="false" :aria-label="t('shareCard.translation')" :placeholder="t('shareCard.translation')" />
                    </div>
                  </div>
                  <label v-if="preferences.showSource" class="fr-card-source">
                    <span class="fr-card-sr-only">{{ t('shareCard.source') }}</span>
                    <input v-model="excerpt.source" maxlength="160" :aria-label="t('shareCard.source')" :placeholder="t('shareCard.sourceHint')" />
                  </label>
                </div>
              </div>
            </div>
          </section>
          <aside class="fr-card-controls" :aria-label="t('shareCard.customize')">
            <fieldset class="fr-card-fieldset"><legend class="fr-card-sr-only">{{ t('shareCard.style') }}</legend>
              <div class="fr-card-themes">
                <button v-for="theme in SHARE_CARD_THEMES" :key="theme" type="button" :data-theme="theme" :aria-pressed="!flexokiActive && preferences.theme === theme" @click="selectTheme(theme)">
                  <span class="fr-card-swatch" :class="`fr-card-swatch--${theme}`" :style="swatchStyle(theme)" aria-hidden="true"><i /><i /></span><span>{{ t(`shareCard.theme.${theme}`) }}</span>
                </button>
                <button type="button" data-theme="flexoki" :aria-pressed="flexokiActive" @click="selectFlexoki">
                  <span class="fr-card-swatch fr-card-swatch--flexoki" :style="swatchStyle('flexoki')" aria-hidden="true"><i /><i /></span><span>{{ t('uiCraft.shareCard.themeFlexoki') }}</span>
                </button>
              </div>
            </fieldset>
            <div v-show="moreOpen" class="fr-card-more-panel">
              <div class="fr-card-options-row">
                <fieldset class="fr-card-choice"><legend>{{ t('shareCard.format') }}</legend><div class="fr-card-segments">
                  <button v-for="format in ['auto', 'square'] as const" :key="format" type="button" :data-format="format" :aria-pressed="preferences.format === format" @click="setPreference('format', format)">{{ t(`shareCard.${format}`) }}</button>
                </div></fieldset>
                <fieldset class="fr-card-choice"><legend>{{ t('shareCard.fontSize') }}</legend><div class="fr-card-segments">
                  <button v-for="size in ['small', 'medium', 'large'] as const" :key="size" type="button" :data-font-size="size" :aria-pressed="preferences.fontSize === size" @click="setPreference('fontSize', size)">{{ t(`shareCard.${size}`) }}</button>
                </div></fieldset>
              </div>
              <div class="fr-card-checks">
                <label v-for="key in ['translationFirst', 'showSource'] as const" :key="key"><span>{{ t(`shareCard.${key}`) }}</span><input type="checkbox" role="switch" :data-setting="key" :checked="preferences[key]" @change="setPreference(key, ($event.target as HTMLInputElement).checked)" /></label>
              </div>
            </div>
          </aside>
        </div>
        <footer class="fr-card-footer">
          <div class="fr-card-status-slot">
            <p class="fr-card-local-note" :class="{'is-hidden': hasFeedback}" :aria-hidden="hasFeedback">
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2.5 4.5 5v4.6c0 3.7 2.4 6.8 5.5 7.9 3.1-1.1 5.5-4.2 5.5-7.9V5L10 2.5Z" /><path d="m7.5 10.2 1.7 1.7 3.5-3.8" /></svg>
              <span>{{ t('shareCard.local') }}</span>
            </p>
            <div class="fr-card-feedback-region" aria-live="polite" aria-atomic="true">
              <p v-if="hasFeedback" :key="feedbackSequence" class="fr-card-feedback" :class="{'is-error': renderError || statusError, 'is-success': status && !statusError && !renderError, 'is-pending': !status && !renderError}">
                <svg v-if="status || renderError" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8"/><path v-if="statusError || renderError" d="M10 5v6m0 3v.2"/><path v-else d="m6 10 3 3 5-6"/></svg>
                <span v-else class="fr-card-spinner" aria-hidden="true" />
                <span>{{ renderError || status || t('shareCard.rendering') }}</span>
              </p>
            </div>
          </div>
          <div class="fr-card-export-actions">
            <button type="button" data-action="copy" :class="{'is-busy': activeAction === 'copy'}" :disabled="!ready || busy || !copyAvailable" :aria-busy="activeAction === 'copy'" :title="copyAvailable ? t('shareCard.copy') : undefined" @click="copyImage"><span class="fr-card-btn-label">{{ t('shareCard.copy') }}</span><span v-if="activeAction === 'copy'" class="fr-card-spinner fr-card-btn-spinner" aria-hidden="true" /></button>
            <button class="fr-card-primary" type="button" :disabled="!ready || busy" @click="saveImage">{{ t('shareCard.save') }}</button>
          </div>
          <p v-if="!copyAvailable" class="fr-card-fallback">{{ t('shareCard.copyUnavailable') }}</p>
        </footer>
        </div>
      </template>
    </dialog>
  </div>
</template>

<script setup lang="ts">
import browser from 'webextension-polyfill';
import {computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch} from 'vue';
import {config, configReady, requestConfigPatch} from '@/src/services/config/store';
import {normalizeShareCardPreferences, SHARE_CARD_THEMES, type ShareCardPreferences, type ShareCardTheme} from '@/src/core/config/shareCard';
import {useUiI18n} from '@/src/ui/i18n';
import {useThemeMode} from '@/src/ui/useThemeMode';
import {type ShareCardExcerpt} from '../core';
import {CARD_PREVIEW_STYLES, CARD_SWATCH_STYLES, type ShareCardPreviewThemeId} from '../themes';
import {renderShareCard, ShareCardRenderError, type RenderedShareCard} from '../render';
import {canCopyCardImage, copyCardImage, shareCardFilename} from '../export';

const emit = defineEmits<{closed: []}>();
const {t, language} = useUiI18n();
const dialog = ref<HTMLDialogElement>();
const canvasSlot = ref<HTMLElement>();
const opened = ref(false);
const moreOpen = ref(false);
const flexokiActive = ref(false);
const preferences = ref(normalizeShareCardPreferences());
const activePreviewTheme = computed<ShareCardPreviewThemeId>(() => flexokiActive.value ? 'flexoki' : preferences.value.theme);
const liveCardStyle = computed(() => CARD_PREVIEW_STYLES[activePreviewTheme.value]);
const swatchStyle = (theme: ShareCardPreviewThemeId) => CARD_SWATCH_STYLES[theme];
function selectTheme(theme: ShareCardTheme): void {
    flexokiActive.value = false;
    setPreference('theme', theme);
}
function selectFlexoki(): void {
    flexokiActive.value = true;
    setPreference('theme', 'linen');
}
const excerpt = reactive<ShareCardExcerpt>({original: '', translation: '', source: ''});
const result = shallowRef<RenderedShareCard | null>(null);
const imageUrl = ref('');
const renderError = ref('');
const rendering = ref(false);
const busy = ref(false);
const status = ref('');
const statusError = ref(false);
const feedbackSequence = ref(0);
const activeAction = ref<'copy' | ''>('');
const copyAvailable = canCopyCardImage();
const {isDarkTheme, syncTheme} = useThemeMode({
    onConfigChange: () => {
        if (opened.value) syncPreferences();
    },
});
const ready = computed(() => Boolean(result.value && !renderError.value && !rendering.value));
const hasFeedback = computed(() => Boolean(status.value || renderError.value || rendering.value));
let generation = 0;
let openGeneration = 0;
let renderTimer: ReturnType<typeof setTimeout> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;
let saveQueue = Promise.resolve();
let renderController: AbortController | undefined;
const pendingPreferences = new Map<keyof ShareCardPreferences, {value: unknown}>();

function releaseImage(): void {
    if (imageUrl.value) URL.revokeObjectURL(imageUrl.value);
    if (result.value) { result.value.canvas.width = 0; result.value.canvas.height = 0; }
    imageUrl.value = ''; result.value = null; canvasSlot.value?.replaceChildren();
}
function cleanup(): void {
    const wasOpened = opened.value;
    opened.value = false; openGeneration++; generation++;
    renderController?.abort(); renderController = undefined;
    clearTimeout(renderTimer); clearTimeout(saveTimer); releaseImage(); rendering.value = false;
    Object.assign(excerpt, {original: '', translation: '', source: ''});
    status.value = ''; statusError.value = false; renderError.value = ''; busy.value = false; activeAction.value = '';
    if (wasOpened) emit('closed');
}
function close(): void { dialog.value?.close(); cleanup(); }
async function open(value: ShareCardExcerpt): Promise<void> {
    const current = ++openGeneration;
    generation++; renderController?.abort(); clearTimeout(renderTimer); clearTimeout(saveTimer);
    rendering.value = true;
    await configReady;
    if (disposed || current !== openGeneration) return;
    moreOpen.value = false;
    busy.value = false; activeAction.value = ''; status.value = ''; statusError.value = false;
    syncTheme();
    syncPreferences();
    Object.assign(excerpt, value);
    opened.value = true;
    await nextTick();
    if (disposed || !opened.value || current !== openGeneration) return;
    if (!dialog.value?.open) dialog.value?.showModal();
    scheduleRender();
}
function syncPreferences(): void {
    preferences.value = normalizeShareCardPreferences({...config.shareCard,
        ...Object.fromEntries(Array.from(pendingPreferences, ([key, entry]) => [key, entry.value]))});
    if (preferences.value.theme !== 'linen') flexokiActive.value = false;
}
function setPreference(key: keyof ShareCardPreferences, value: unknown): void {
    const entry = {value}; pendingPreferences.set(key, entry);
    preferences.value = normalizeShareCardPreferences({...preferences.value, [key]: value});
    const current = openGeneration;
    // 执行时等待水合并合并最新配置；旧回执不能覆盖尚未保存的新选择。
    saveQueue = saveQueue.then(async () => {
        await configReady;
        await requestConfigPatch({shareCard: normalizeShareCardPreferences({...config.shareCard, [key]: value})}, browser.runtime.sendMessage.bind(browser.runtime));
    }).catch(() => {
        if (disposed || !opened.value || current !== openGeneration) return;
        showFeedback('shareCard.preferenceFailed', true);
    }).finally(() => {
        if (pendingPreferences.get(key) === entry) pendingPreferences.delete(key);
        if (!disposed && opened.value) syncPreferences();
    });
}
function scheduleRender(): void {
    if (!opened.value) return;
    const current = ++generation;
    rendering.value = true; renderError.value = '';
    // 渲染期间保留上张画面避免布局闪动；ready 立即变为 false，不允许保存过期内容。
    clearTimeout(renderTimer); renderController?.abort();
    const controller = new AbortController(); renderController = controller;
    renderTimer = setTimeout(async () => {
        try {
            const rendered = await renderShareCard({...excerpt}, {...preferences.value}, controller.signal);
            if (!opened.value || current !== generation || disposed) { rendered.canvas.width = 0; rendered.canvas.height = 0; return; }
            releaseImage();
            rendered.canvas.setAttribute('role', 'img');
            rendered.canvas.setAttribute('aria-label', t('shareCard.previewAlt'));
            canvasSlot.value?.replaceChildren(rendered.canvas);
            result.value = rendered; imageUrl.value = URL.createObjectURL(rendered.blob);
        } catch (error) {
            if (!opened.value || current !== generation || disposed) return;
            releaseImage();
            renderError.value = t(`shareCard.error.${error instanceof ShareCardRenderError ? error.reason : 'canvas'}`);
        } finally { if (current === generation) rendering.value = false; }
    }, 100);
}
function showFeedback(key: string, error = false): void {
    statusError.value = error; status.value = t(key); feedbackSequence.value++;
}
function saveImage(): void {
    if (!ready.value || !dialog.value || busy.value) return;
    const current = openGeneration; busy.value = true;
    let link: HTMLAnchorElement | undefined;
    try {
        link = document.createElement('a'); link.href = imageUrl.value; link.download = shareCardFilename(); link.hidden = true;
        dialog.value.append(link); link.click();
        if (!disposed && opened.value && current === openGeneration) showFeedback('shareCard.saved');
    } catch { if (!disposed && opened.value && current === openGeneration) showFeedback('shareCard.saveFailed', true); }
    finally {
        try { link?.remove(); } catch { /* 清理失败不影响提示和后续操作。 */ }
        // 下载是同步交付，短暂锁定覆盖真实双击的第二个事件；关闭/重开会清除此计时器。
        if (!disposed && opened.value && current === openGeneration) {
            clearTimeout(saveTimer); saveTimer = setTimeout(() => {
                if (!disposed && opened.value && current === openGeneration) busy.value = false;
            }, 400);
        }
    }
}
async function copyImage(): Promise<void> {
    if (!ready.value || !result.value || busy.value) return;
    const current = openGeneration;
    busy.value = true; activeAction.value = 'copy';
    try {
        // PNG 已在预览时生成；可信点击内立即调用，避免异步渲染耗掉瞬时用户激活。
        await copyCardImage(result.value.blob);
        if (current !== openGeneration || !opened.value || disposed) return;
        showFeedback('shareCard.copied');
    } catch {
        if (current !== openGeneration || !opened.value || disposed) return;
        showFeedback('shareCard.copyFailed', true);
    } finally { if (!disposed && current === openGeneration) { busy.value = false; activeAction.value = ''; } }
}
watch([preferences, excerpt, language], scheduleRender, {deep: true, flush: 'sync'});
onBeforeUnmount(() => {
    disposed = true;
    dialog.value?.close();
    cleanup();
    clearTimeout(renderTimer);
    releaseImage();
});
defineExpose({open, close});
</script>

<style scoped>
.fr-card-root {
  --fr-sc-bg: var(--fr-color-surface);
  --fr-sc-soft: var(--fr-color-surface-soft);
  --fr-sc-stage: var(--fr-color-canvas);
  --fr-sc-hover: var(--fr-color-surface-hover);
  --fr-sc-line: var(--fr-border-subtle);
  --fr-sc-line-strong: var(--fr-color-line-strong);
  --fr-sc-ink: var(--fr-color-ink);
  --fr-sc-muted: var(--fr-color-muted);
  --fr-sc-brand: var(--fr-color-brand);
  --fr-sc-brand-strong: var(--fr-color-brand-strong);
  --fr-sc-brand-soft: var(--fr-color-brand-soft);
  --fr-sc-brand-border: var(--fr-color-brand-border);
  --fr-sc-switch-off: var(--fr-color-line-strong);
  --fr-sc-ease: var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
  font: 13px/1.5 var(--interface-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', sans-serif);
  color: var(--fr-sc-ink);
  text-align: left;
  color-scheme: light;
}
.fr-card-root--dark {
  --fr-sc-switch-off: var(--fr-color-line-strong);
  color-scheme: dark;
}
*, *::before, *::after { box-sizing: border-box; }
button, input, textarea, select { font: inherit; } button, select, input[type=checkbox], summary { cursor: pointer; }
button { border: 1px solid var(--fr-sc-line); border-radius: var(--fr-radius-sm, 8px); background: var(--fr-sc-bg); color: inherit; padding: 8px 13px; transition: background-color var(--fr-duration-instant, 120ms) var(--fr-sc-ease), border-color var(--fr-duration-instant, 120ms) var(--fr-sc-ease), color var(--fr-duration-instant, 120ms) var(--fr-sc-ease), transform var(--fr-duration-instant, 120ms) var(--fr-sc-ease); }
button:hover:not(:disabled) { border-color: var(--fr-sc-line-strong); background: var(--fr-sc-hover); }
button:active:not(:disabled) { transform: scale(.985); }
button:disabled { cursor: not-allowed; opacity: .45; }
button:focus-visible, input:focus-visible, textarea:focus-visible, summary:focus-visible { outline: var(--fr-focus-width, 2px) solid var(--fr-sc-brand-strong); outline-offset: 2px; }
.fr-card-dialog { position: fixed; inset: 0; margin: auto; width: min(364px, calc(100vw - 24px)); max-width: none; max-height: min(520px, calc(100dvh - 32px)); padding: 0; border: 1px solid var(--fr-sc-line); border-radius: var(--fr-radius-sheet, 14px); background: var(--fr-sc-bg); color: var(--fr-sc-ink); box-shadow: var(--fr-shadow-lg, 0 16px 44px rgba(17, 22, 34, .20)); overflow: hidden; overscroll-behavior: contain; }
.fr-card-root--dark .fr-card-dialog { box-shadow: var(--fr-shadow-lg, 0 20px 52px rgba(0, 0, 0, .56)); }
.fr-card-dialog[open] { display: flex; flex-direction: column; }
.fr-card-dialog::backdrop { background: rgba(16, 20, 30, .42); }
.fr-card-body { display: contents; }
.fr-card-header { display: flex; justify-content: space-between; gap: 8px; align-items: center; padding: 8px 10px 8px 12px; border-bottom: 1px solid var(--fr-sc-line); background: var(--fr-sc-soft); flex-shrink: 0; }
.fr-card-title-row { display: flex; align-items: baseline; gap: 7px; min-width: 0; }
h2 { margin: 0; font-size: var(--fr-text-base, 13px); font-weight: 600; line-height: 1.3; letter-spacing: -.01em; }
.fr-card-meta { color: var(--fr-sc-muted); font-size: var(--fr-text-xs, 11px); font-weight: 500; font-variant-numeric: tabular-nums; white-space: nowrap; }
.fr-card-header-actions { display: flex; align-items: center; gap: 3px; flex: none; }
.fr-card-icon-btn, .fr-card-close { display: grid; place-items: center; width: 24px; height: 24px; padding: 0; border-color: transparent; border-radius: var(--fr-radius-xs, 6px); background: transparent; color: var(--fr-sc-muted); }
.fr-card-icon-btn:hover, .fr-card-close:hover { border-color: transparent; background: var(--fr-sc-hover); color: var(--fr-sc-ink); }
.fr-card-icon-btn[aria-pressed=true] { border-color: var(--fr-sc-brand-border); background: var(--fr-sc-brand-soft); color: var(--fr-sc-brand-strong); }
.fr-card-workspace { min-height: 0; overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: color-mix(in srgb, var(--fr-sc-muted) 35%, transparent) transparent; }
.fr-card-preview { padding: 10px 12px 4px; min-width: 0; }
.fr-card-image-wrap { position: relative; display: flex; justify-content: center; align-items: center; }
.fr-card-live {
  --ed-primary-size: 14px;
  --ed-secondary-size: 11.5px;
  width: 100%;
  border: 1px solid var(--ed-border);
  border-radius: var(--fr-radius-md, 10px);
  background: var(--ed-outer);
  box-shadow: var(--fr-shadow-xs);
  transition: border-color var(--fr-duration-fast, 160ms) var(--fr-sc-ease);
}
.fr-card-live.is-size-small { --ed-primary-size: 12.5px; --ed-secondary-size: 11px; }
.fr-card-live.is-size-large { --ed-primary-size: 15.5px; --ed-secondary-size: 12.5px; }
.fr-card-live.is-square { max-width: 236px; aspect-ratio: 1 / 1; display: flex; }
.fr-card-live.is-square .fr-card-live-sheet { flex: 1; display: flex; flex-direction: column; justify-content: center; }
.fr-card-live-sheet { position: relative; width: 100%; padding: 16px 18px 14px; }
.fr-card-live--moss .fr-card-live-sheet { padding-left: 22px; }
.fr-card-live--moss .fr-card-live-sheet::before { content: ''; position: absolute; left: 11px; top: 16px; bottom: 16px; width: 2px; border-radius: 2px; background: var(--ed-rail); }
.fr-card-live-accent { display: block; width: 18px; height: 2px; margin: 0 0 9px 2px; border-radius: 2px; background: var(--ed-accent); }
.fr-card-live--prism .fr-card-live-accent { width: 24px; }
.fr-card-live-fields { display: flex; flex-direction: column; gap: 7px; }
.fr-card-live.is-reverse .fr-card-live-fields { flex-direction: column-reverse; }
.fr-card-live.is-columns .fr-card-live-fields { display: grid; grid-template-columns: 1fr 1px 1fr; align-items: start; gap: 10px; }
.fr-card-live.is-columns.is-reverse .fr-card-live-original { order: 3; }
.fr-card-live.is-columns.is-reverse .fr-card-live-divider { order: 2; }
.fr-card-live.is-columns.is-reverse .fr-card-live-translation { order: 1; }
.fr-card-live-divider { display: block; width: 18px; height: 2px; margin-left: 2px; border-radius: 2px; background: var(--ed-rule); }
.fr-card-live.is-centered .fr-card-live-divider { margin-inline: auto; }
.fr-card-live.is-columns .fr-card-live-divider { width: 1px; height: 100%; min-height: 28px; margin-left: 0; align-self: stretch; }
.fr-card-autogrow { display: grid; min-width: 0; }
.fr-card-autogrow::after, .fr-card-autogrow textarea {
  grid-area: 1 / 1;
  font: inherit;
  color: inherit;
  text-align: inherit;
  line-height: inherit;
  letter-spacing: inherit;
  padding: 2px 3px;
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.fr-card-autogrow::after { content: attr(data-value); visibility: hidden; pointer-events: none; }
.fr-card-autogrow textarea { width: 100%; min-width: 0; min-height: 0; border: 1px solid transparent; border-radius: 5px; background: transparent; overflow: hidden; resize: none; transition: border-color var(--fr-duration-instant, 120ms) var(--fr-sc-ease), background-color var(--fr-duration-instant, 120ms) var(--fr-sc-ease); }
.fr-card-autogrow textarea:hover { background: color-mix(in srgb, var(--ed-ink) 3.5%, transparent); }
.fr-card-autogrow textarea:focus { border-color: color-mix(in srgb, var(--fr-sc-brand) 48%, transparent); background: color-mix(in srgb, var(--ed-ink) 4.5%, transparent); }
.fr-card-autogrow textarea:focus-visible { border-color: var(--fr-sc-brand-strong); outline: var(--fr-focus-width, 2px) solid var(--fr-sc-brand-strong); outline-offset: 2px; box-shadow: var(--fr-focus-ring, 0 0 0 3px color-mix(in srgb, var(--fr-sc-brand) 18%, transparent)); }
.fr-card-live-original { font-family: var(--ed-font); font-size: var(--ed-primary-size); font-weight: 600; line-height: 1.46; color: var(--ed-ink); }
.fr-card-live-translation { font-size: var(--ed-secondary-size); font-weight: 400; line-height: 1.6; color: var(--ed-sub); }
.fr-card-live.is-reverse .fr-card-live-translation { font-family: var(--ed-font); font-size: var(--ed-primary-size); font-weight: 600; line-height: 1.46; color: var(--ed-ink); }
.fr-card-live.is-reverse .fr-card-live-original { font-family: inherit; font-size: var(--ed-secondary-size); font-weight: 400; line-height: 1.6; color: var(--ed-sub); }
.fr-card-live.is-centered .fr-card-live-original, .fr-card-live.is-centered .fr-card-live-translation, .fr-card-live.is-centered .fr-card-source input { text-align: center; }
.fr-card-live .fr-card-source { display: block; margin: 10px 0 0; padding-top: 7px; border-top: 1px solid var(--ed-footer-line); }
.fr-card-live .fr-card-source input { width: 100%; padding: 1px 3px; border: 1px solid transparent; border-radius: 4px; background: transparent; color: var(--ed-muted); font-size: var(--fr-text-xs, 11px); line-height: 1.4; }
.fr-card-live .fr-card-source input:hover { background: color-mix(in srgb, var(--ed-ink) 3.5%, transparent); }
.fr-card-live .fr-card-source input:focus { border-color: color-mix(in srgb, var(--fr-sc-brand) 48%, transparent); background: color-mix(in srgb, var(--ed-ink) 4.5%, transparent); color: var(--ed-ink); }
.fr-card-live .fr-card-source input:focus-visible { border-color: var(--fr-sc-brand-strong); outline: var(--fr-focus-width, 2px) solid var(--fr-sc-brand-strong); outline-offset: 2px; box-shadow: var(--fr-focus-ring, 0 0 0 3px color-mix(in srgb, var(--fr-sc-brand) 18%, transparent)); }
.fr-card-controls { padding: 6px 12px 8px; min-width: 0; display: grid; grid-template-columns: 1fr 1fr; column-gap: 10px; }
.fr-card-fieldset { border: 0; padding: 0; margin: 0; grid-column: 1/-1; }
.fr-card-sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.fr-card-themes { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; }
.fr-card-themes button { display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 27px; padding: 0 5px; font-size: var(--fr-text-xs, 11px); font-weight: 500; color: var(--fr-sc-muted); background: var(--fr-sc-soft); border: 1px solid var(--fr-sc-line); border-radius: 7px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.fr-card-themes button:hover { background: var(--fr-sc-hover); border-color: var(--fr-sc-line-strong); color: var(--fr-sc-ink); }
.fr-card-themes button[aria-pressed=true] { border-color: var(--fr-sc-brand); background: var(--fr-sc-brand-soft); color: var(--fr-sc-brand-strong); font-weight: 600; box-shadow: inset 0 0 0 0.5px var(--fr-sc-brand); }
.fr-card-swatch { position: relative; flex: none; display: block; width: 12px; height: 12px; border-radius: 4px; overflow: hidden; box-shadow: inset 0 0 0 1px rgba(0, 0, 0, .12); }
.fr-card-root--dark .fr-card-swatch { box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .22); }
.fr-card-swatch i { display: none; }
.fr-card-more-panel { grid-column: 1/-1; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--fr-sc-line); }
.fr-card-options-row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
label { display: grid; gap: 3px; font-size: var(--fr-text-xs, 11px); font-weight: 500; color: var(--fr-sc-ink); }
select, input:not([type=checkbox]), textarea { width: 100%; min-width: 0; border: 1px solid var(--fr-sc-line); background: var(--fr-sc-soft); color: var(--fr-sc-ink); border-radius: 7px; padding: 5px 8px; font-size: var(--fr-text-xs, 11px); transition: border-color var(--fr-duration-instant, 120ms) var(--fr-sc-ease), background-color var(--fr-duration-instant, 120ms) var(--fr-sc-ease); }
input:not([type=checkbox]):focus, textarea:focus { border-color: var(--fr-sc-brand-strong); background: var(--fr-sc-bg); }
.fr-card-choice { min-width: 0; border: 0; padding: 0; margin: 0; }
.fr-card-choice legend { margin-bottom: 4px; padding: 0; font-size: var(--fr-text-xs, 11px); font-weight: 500; color: var(--fr-sc-muted); }
.fr-card-segments { display: flex; gap: 2px; padding: 2px; border: 1px solid var(--fr-sc-line); border-radius: 7px; background: var(--fr-sc-soft); }
.fr-card-segments button { flex: 1; min-width: 0; min-height: 24px; padding: 2px 4px; border: 0; border-radius: 5px; background: transparent; font-size: var(--fr-text-xs, 11px); font-weight: 500; color: var(--fr-sc-muted); }
.fr-card-segments button:hover { background: var(--fr-sc-hover); color: var(--fr-sc-ink); }
.fr-card-segments button[aria-pressed=true] { background: var(--fr-sc-bg); color: var(--fr-sc-brand-strong); font-weight: 600; box-shadow: var(--fr-shadow-thumb); }
.fr-card-checks { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin: 8px 0 0; }
.fr-card-checks label { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; min-height: 30px; padding: 0 9px; border: 1px solid var(--fr-sc-line); border-radius: 7px; background: var(--fr-sc-soft); cursor: pointer; }
.fr-card-checks label span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
input[type=checkbox] { appearance: none; flex: none; position: relative; margin: 0; width: 30px; height: 17px; border: 0; border-radius: var(--fr-radius-full, 9999px); background: var(--fr-sc-switch-off); transition: background-color var(--fr-duration-fast, 160ms) var(--fr-sc-ease); }
input[type=checkbox]::before { content: ''; position: absolute; top: 2px; left: 2px; width: 13px; height: 13px; border-radius: 50%; background: var(--fr-on-brand); box-shadow: var(--fr-shadow-thumb); transition: transform var(--fr-duration-fast, 160ms) var(--fr-sc-ease); }
input[type=checkbox]:checked { background: var(--fr-sc-brand); }
input[type=checkbox]:checked::before { transform: translateX(13px); }
.fr-card-source { margin-bottom: 4px; }
textarea { resize: vertical; min-height: 48px; line-height: 1.5; }
.fr-card-footer { display: flex; align-items: center; justify-content: flex-end; gap: 7px 8px; flex-wrap: wrap; padding: 8px 12px; border-top: 1px solid var(--fr-sc-line); background: var(--fr-sc-soft); flex-shrink: 0; }
.fr-card-status-slot { width: 100%; display: grid; align-items: center; }
.fr-card-status-slot > * { grid-area: 1 / 1; min-width: 0; }
.fr-card-feedback-region { width: 100%; min-height: 30px; display: flex; align-items: center; pointer-events: none; }
.fr-card-feedback { display: flex; align-items: center; gap: 6px; margin: 0; width: 100%; min-height: 30px; padding: 6px 9px; border: 1px solid color-mix(in srgb, var(--fr-info) 24%, transparent); border-radius: 7px; background: var(--fr-info-soft); color: var(--fr-info); font-size: var(--fr-text-xs, 11px); line-height: 1.45; overflow-wrap: anywhere; pointer-events: auto; }
.fr-card-feedback.is-success { background: var(--fr-success-soft); border-color: color-mix(in srgb, var(--fr-success) 24%, transparent); color: var(--fr-success); }
.fr-card-feedback.is-error { background: var(--fr-danger-soft); border-color: color-mix(in srgb, var(--fr-danger) 24%, transparent); color: var(--fr-danger); }
.fr-card-feedback svg, .fr-card-local-note svg { width: 15px; height: 15px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.fr-card-export-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-left: auto; max-width: 100%; }
.fr-card-export-actions button { position: relative; display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 28px; padding: 0 11px; border-radius: 7px; font-size: var(--fr-text-xs, 11px); font-weight: 500; }
.fr-card-export-actions button.is-busy .fr-card-btn-label { visibility: hidden; }
.fr-card-btn-spinner { position: absolute; inset: 0; margin: auto; }
.fr-card-primary { border-color: var(--fr-color-brand-action); background: var(--fr-color-brand-action-gradient); color: var(--fr-on-brand); font-weight: 600; box-shadow: var(--fr-shadow-brand-action); }
.fr-card-primary:hover:not(:disabled) { border-color: var(--fr-color-brand-action-hover); background: var(--fr-color-brand-action-gradient-hover); color: var(--fr-on-brand); }
.fr-card-local-note { display: flex; align-items: center; gap: 6px; margin: 0; width: 100%; min-height: 30px; padding: 6px 9px; border: 1px solid var(--fr-sc-line); border-radius: 7px; background: var(--fr-sc-bg); color: var(--fr-sc-muted); font-size: var(--fr-text-xs, 11px); line-height: 1.45; overflow-wrap: anywhere; }
.fr-card-local-note.is-hidden { visibility: hidden; }
.fr-card-fallback { flex-basis: 100%; margin: 0; font-size: var(--fr-text-xs, 11px); color: var(--fr-sc-muted); }
.fr-card-spinner { display: inline-block; width: 14px; height: 14px; flex: none; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: fr-card-spin .8s linear infinite; }
@keyframes fr-card-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .fr-card-spinner { animation: none; }
  button, summary::before, input, textarea, input[type=checkbox], input[type=checkbox]::before, .fr-card-live { transition: none; }
}
:root[data-reduced-motion="true"] .fr-card-spinner,
:host([data-reduced-motion="true"]) .fr-card-spinner { animation: none; }
:root[data-reduced-motion="true"] :is(button, summary::before, input, textarea, input[type=checkbox], input[type=checkbox]::before, .fr-card-live),
:host([data-reduced-motion="true"]) :is(button, summary::before, input, textarea, input[type=checkbox], input[type=checkbox]::before, .fr-card-live) { transition: none; }
@media (max-width: 460px) { .fr-card-dialog { width: calc(100vw - 16px); max-height: calc(100dvh - 16px); border-radius: var(--fr-radius-lg, 12px); } .fr-card-header { padding: 12px 16px; } .fr-card-preview { padding: 10px 14px 4px; } .fr-card-controls { padding: 10px 14px 6px; } .fr-card-footer { padding: 12px 14px; } .fr-card-local-note { width: 100%; } .fr-card-export-actions { width: 100%; } .fr-card-export-actions button { flex: 1; min-width: 0; min-height: 36px; white-space: normal; overflow-wrap: anywhere; line-height: 1.5; } }
@media (max-width: 460px) { .fr-card-dialog:not(:lang(zh)) .fr-card-options-row { grid-template-columns: 1fr; } }
@media (max-width: 380px) { .fr-card-options-row { grid-template-columns: 1fr; } }
@media (any-pointer: coarse) {
  .fr-card-dialog button, summary { min-width: 44px; min-height: 44px; }
  .fr-card-close { width: 44px; height: 44px; flex: none; }
  .fr-card-header > div { min-width: 0; overflow-wrap: anywhere; }
  summary, .fr-card-export-actions button { font-size: var(--fr-text-md, 14px); }
  .fr-card-segments button { font-size: var(--fr-text-base, 13px); }
  input:not([type=checkbox]), textarea { min-height: 44px; font-size: 16px; }
}
@media (any-pointer: coarse) and (max-height: 480px) {
  .fr-card-body { display: block; flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
  .fr-card-workspace { overflow: visible; }
}
</style>
