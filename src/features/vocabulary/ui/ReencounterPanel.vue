<!--
 * @file src/features/vocabulary/ui/ReencounterPanel.vue
 * 文件职责：在独立 Shadow UI 中呈现阅读时再次遇见的表达、行内复习反馈与新旧原句对照。
 * 主要内容：提供可键盘访问的轻量入口、文档级 Escape 关闭与焦点闭环、ShadowRoot 焦点归位、翻页保焦、视口上下自适应翻转、同句重复保存防护及附近命中导航；仅在反馈展示边界本地化读取、讲解与保存提示，不扫描用户原句；对齐 shadow-tokens.css 深浅色与 WCAG 2.2 AA 对比度契约，主动请求当前语境讲解，无关配置通知保留当前回答，讲解输入变化与卸载取消旧请求，支持重试、本次暂停和关闭标记。
 * 模块边界：不扫描或改写网页、不读取词书数据库、不更新掌握度；读取交给内容挂载器，模型交给既有阅读助手，界面样式只作用于本组件。
 -->
<template>
  <div v-if="!state.paused" ref="uiRoot" class="reencounter-ui" :class="{dark}">
    <button v-if="state.occurrences.length && !state.current" ref="entryButton" class="reencounter-entry" type="button" @click="open(state.occurrences[0])">
      <UiIcon name="book" :size="15" /><span>{{ t('reencounter.entry', {count: state.occurrences.length}) }}</span>
    </button>
    <section v-if="state.current" ref="panel" class="reencounter-panel" role="dialog" :aria-label="t('reencounter.title')" :style="position">
      <header><span>{{ t('reencounter.title') }}</span><button ref="closeButton" type="button" :aria-label="t('reencounter.close')" @click="close">×</button></header>
      <div class="term-heading">
        <h3 data-i18n-ignore>{{ state.current.entry.term }}</h3>
        <div v-if="entryMeta" class="term-badges">
          <span v-if="entryMeta.due" class="status-badge is-due" data-testid="reencounter-due-badge">{{ t('readingMemory.reencounterDue') }}</span>
          <span v-if="entryMeta.masteryLevel !== undefined" class="status-badge" data-testid="reencounter-mastery-badge">{{ t('readingMemory.reencounterMastery', {level: entryMeta.masteryLevel}) }}</span>
        </div>
      </div>
      <div class="sentence-section"><h4>{{ t('reencounter.current') }}</h4><blockquote data-i18n-ignore>{{ state.current.sentence }}</blockquote></div>
      <p v-if="state.loading" class="hint" role="status">{{ t('reencounter.loading') }}</p>
      <template v-else-if="state.saved">
        <div class="sentence-section"><h4>{{ t('reencounter.saved') }}</h4><blockquote v-if="state.saved.savedSentence" data-i18n-ignore>{{ state.saved.savedSentence }}</blockquote><p v-else class="hint">{{ t('reencounter.noSentence') }}</p><small v-if="state.saved.savedTitle" data-i18n-ignore>{{ state.saved.savedTitle }}</small></div>
        <details v-if="state.saved.reference" class="saved-reference"><summary>{{ t('reencounter.reference') }}</summary><ReadingAnswer :text="state.saved.reference" /></details>
        <div v-if="review || saveSentence" class="inline-srs-actions" :aria-busy="Boolean(state.mutating)">
          <div v-if="review" class="srs-rating-row" role="group" :aria-label="t('readingMemory.reencounterReviewActions')">
            <button type="button" class="srs-again" data-testid="reencounter-srs-again" :disabled="state.mutating" @click="review('again')">{{ t('readingMemory.reencounterAgain') }}</button>
            <button type="button" class="srs-good" data-testid="reencounter-srs-good" :disabled="state.mutating" @click="review('good')">{{ t('readingMemory.reencounterGood') }}</button>
            <button type="button" class="srs-mastered" data-testid="reencounter-srs-mastered" :disabled="state.mutating" @click="review('manual-mastered')">{{ t('readingMemory.reencounterMastered') }}</button>
          </div>
          <button v-if="saveSentence && state.current.sentence?.trim()" type="button" class="save-context-button" data-testid="reencounter-save-sentence" :disabled="state.mutating || isSameSavedSentence" :title="isSameSavedSentence ? t('readingMemory.reencounterSentenceAlreadySaved') : undefined" @click="saveSentence()">{{ t(isSameSavedSentence ? 'readingMemory.reencounterSentenceAlreadySaved' : 'readingMemory.reencounterSaveSentence') }}</button>
        </div>
        <p v-if="state.actionNotice" class="hint" role="status" data-testid="reencounter-action-notice">{{ t(state.actionNotice) }}</p>
        <p v-if="state.actionError" class="error" role="alert" data-testid="reencounter-action-error">{{ state.actionError.startsWith('readingMemory.') ? t(state.actionError) : translateLegacy(state.actionError) }}</p>
      </template>
      <p v-if="state.error" class="error" role="alert">{{ state.error === '收藏暂时无法读取' ? t('reencounter.readFailed') : translateLegacy(state.error) }} <button type="button" @click="retry">{{ t('reencounter.retry') }}</button></p>
      <div class="meaning-actions"><button v-if="canExplain" class="primary" type="button" :disabled="busy" :title="t('reencounter.requestScope')" @click="explain">{{ answer ? t('reencounter.explainAgain') : t('reencounter.explain') }}</button><button v-if="busy" type="button" @click="stop">{{ t('reencounter.stop') }}</button><button v-if="!canExplain" type="button" @click="settings">{{ t('reencounter.setup') }}</button></div>
      <p v-if="busy" class="hint" role="status">{{ t('reencounter.explaining') }}</p>
      <ReadingAnswer v-if="answer" :text="answer" />
      <p v-if="error" class="error" role="alert">{{ translateLegacy(error) }} <button type="button" @click="explain">{{ t('reencounter.retry') }}</button></p>
      <p v-if="notice" class="hint" role="status">{{ translateLegacy(notice) }}</p>
      <p v-if="!contextAllowed" class="hint">{{ t('reencounter.contextDisabled') }}</p>
      <footer><nav v-if="state.occurrences.length > 1" :aria-label="t('reencounter.navigation')"><button type="button" :aria-label="t('reencounter.previous')" @click="step(-1)">‹</button><span>{{ currentIndex + 1 }} / {{ state.occurrences.length }}</span><button type="button" :aria-label="t('reencounter.next')" @click="step(1)">›</button></nav><details><summary>{{ t('reencounter.options') }}</summary><div class="menu"><button type="button" @click="pause">{{ t('reencounter.pause') }}</button><button type="button" @click="disable">{{ t('reencounter.disable') }}</button></div></details></footer>
    </section>
  </div>
</template>
<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch} from 'vue';
import browser from 'webextension-polyfill';
import {config, subscribeConfig} from '@/src/services/config/store';
import {getHarnessRequestConfigKey} from '@/src/core/config/harness';
import {useUiI18n} from '@/src/ui/i18n';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {ReadingAnswer} from '@/src/features/reading-assistant/ui/answer/public';
import {streamReading} from '@/src/features/reading-assistant/public';
import type {ReencounterInlineReviewRating, ReencounterState} from '../content/reencounterState';
import type {ReencounterOccurrence} from '../content/readingText';

const props = defineProps<{state: ReencounterState; open: (occurrence: ReencounterOccurrence) => unknown; close: () => void;
  pause: () => void; disable: () => unknown; retry: () => unknown;
  review?: (rating: ReencounterInlineReviewRating) => unknown;
  saveSentence?: () => unknown}>();
const {t, translateLegacy} = useUiI18n();
const entryMeta = computed(() => props.state.saved ?? props.state.current?.entry ?? null);
const isSameSavedSentence = computed(() => {
  const current = props.state.current?.sentence?.trim() ?? '';
  const saved = props.state.saved?.savedSentence?.trim() ?? '';
  return Boolean(current && saved && current === saved);
});
const prefs = ref({...config});
const media = window.matchMedia('(prefers-color-scheme: dark)');
const systemDark = ref(media.matches);
const dark = computed(() => prefs.value.theme === 'dark' || (prefs.value.theme === 'auto' && systemDark.value));
const canExplain = computed(() => prefs.value.on && prefs.value.harness.enabled && prefs.value.harness.actions.includes('usage') && contextAllowed.value);
const contextAllowed = computed(() => prefs.value.harness.contextMode === 'paragraph' && prefs.value.harness.maxContextChars > 0);
const currentIndex = computed(() => Math.max(0, props.state.occurrences.findIndex(item => item.entry.id === props.state.current?.entry.id
  && item.ranges[0]?.startContainer === props.state.current.ranges[0]?.startContainer && item.ranges[0]?.startOffset === props.state.current.ranges[0]?.startOffset)));
const uiRoot = ref<HTMLElement>(); const entryButton = ref<HTMLButtonElement>();
const panel = ref<HTMLElement>(); const closeButton = ref<HTMLButtonElement>();
const position = ref({left: '12px', top: '12px'});
const answer = ref(''); const busy = ref(false); const error = ref(''); const notice = ref('');
let generation = 0; let active = true; let request: {cancel: () => void} | undefined;
let previousFocus: HTMLElement | null = null;
let openedFromEntry = false;
const abort = new AbortController();
function resolveActiveElement(): Element | null {
  const root = (panel.value ?? uiRoot.value)?.getRootNode();
  if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot && root.activeElement) {
    return root.activeElement;
  }
  return document.activeElement;
}
function stop(): void { generation += 1; request?.cancel(); request = undefined; if (busy.value) notice.value = t('reencounter.stopped'); busy.value = false; }
function place(): void {
  const occurrence = props.state.current;
  if (!occurrence || !panel.value) return;
  const anchor = occurrence.ranges[0]?.getBoundingClientRect();
  if (!anchor) return;
  const viewport = window.visualViewport;
  const x = viewport?.offsetLeft || 0; const y = viewport?.offsetTop || 0;
  const width = viewport?.width || window.innerWidth; const height = viewport?.height || window.innerHeight;
  const box = panel.value.getBoundingClientRect();
  const minTop = y + 12;
  const maxTop = Math.max(minTop, y + height - box.height - 12);
  const belowTop = anchor.bottom + 8;
  const aboveTop = anchor.top - box.height - 8;
  const preferredTop = belowTop + box.height <= y + height - 12
    ? belowTop
    : aboveTop >= minTop
      ? aboveTop
      : (anchor.top - y > y + height - anchor.bottom ? aboveTop : belowTop);
  position.value = {left: `${Math.max(x + 12, Math.min(anchor.left, x + width - box.width - 12))}px`,
    top: `${Math.max(minTop, Math.min(preferredTop, maxTop))}px`};
}
function handleDocumentKeydown(event: KeyboardEvent): void {
  if (!props.state.current || props.state.paused || !panel.value) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    props.close();
    return;
  }
  if (event.key !== 'Tab') return;
  const controls = Array.from(panel.value.querySelectorAll<HTMLElement>(
    'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
  )).filter(node => {
    if (node.closest('[hidden]')) return false;
    const closedDetails = node.closest('details:not([open])');
    if (!closedDetails) return true;
    return node.tagName === 'SUMMARY'
      && node.parentElement === closedDetails
      && !closedDetails.parentElement?.closest('details:not([open])');
  });
  if (!controls.length) return;
  const first = controls[0]!; const last = controls[controls.length - 1]!;
  const focused = resolveActiveElement();
  if (!focused || !panel.value.contains(focused)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus({preventScroll: true});
    return;
  }
  if (event.shiftKey && focused === first) { event.preventDefault(); last.focus({preventScroll: true}); }
  else if (!event.shiftKey && focused === last) { event.preventDefault(); first.focus({preventScroll: true}); }
}
function step(direction: number): void { const list = props.state.occurrences; props.open(list[(currentIndex.value + direction + list.length) % list.length]); }
function settings(): void { void browser.runtime.sendMessage({type: 'openOptionsPage', section: 'settings-selection'}).catch(() => undefined); }
function explain(): void {
  if (busy.value || !props.state.current || !canExplain.value) return;
  stop(); const owner = generation; const owns = () => active && owner === generation;
  answer.value = ''; error.value = ''; notice.value = ''; busy.value = true;
  const occurrence = props.state.current;
  try {
    request = streamReading({type: 'fluentReadHarness', action: 'run', requestId: crypto.randomUUID(), intent: 'usage',
      selection: {text: occurrence.entry.term, context: occurrence.sentence, sentence: ''},
      question: t('reencounter.question'),
    }, {
      progress(progress) { if (!owns()) return; if (progress.kind === 'text') answer.value = progress.text; },
      result(response) { if (!owns()) return; request = undefined; busy.value = false;
        if (response.success) { answer.value = response.text; notice.value = response.persistenceWarning || ''; } else error.value = response.error; },
      error(failure) { if (owns()) { busy.value = false; request = undefined; error.value = failure.message; } },
    });
  } catch (failure) { if (owns()) { busy.value = false; error.value = failure instanceof Error ? failure.message : t('reencounter.failed'); } }
}
watch(() => props.state.current, async (current, previous) => {
  const focused = resolveActiveElement();
  const hadFocus = Boolean(panel.value?.contains(focused));
  stop(); answer.value = ''; error.value = ''; notice.value = '';
  if (current && !previous) {
    previousFocus = typeof HTMLElement !== 'undefined' && focused instanceof HTMLElement ? focused : null;
    openedFromEntry = Boolean(previousFocus?.classList.contains('reencounter-entry'));
  }
  await nextTick(); if (!active) return;
  if (current) {
    place();
    if (!previous) closeButton.value?.focus({preventScroll: true});
  } else {
    if (hadFocus) {
      if (openedFromEntry && entryButton.value) entryButton.value.focus({preventScroll: true});
      else if (previousFocus?.isConnected) previousFocus.focus({preventScroll: true});
    }
    previousFocus = null;
    openedFromEntry = false;
  }
}, {immediate: true});
watch(() => [answer.value, props.state.saved, props.state.loading, props.state.actionNotice, props.state.actionError, props.state.error], () => { void nextTick(place); });
let revision = getHarnessRequestConfigKey(config);
const unsubscribe = subscribeConfig(next => {
  prefs.value = {...next};
  const nextRevision = getHarnessRequestConfigKey(next);
  if (revision !== nextRevision) { stop(); revision = nextRevision; }
});
const mediaChanged = () => { systemDark.value = media.matches; };
onMounted(() => {
  media.addEventListener('change', mediaChanged);
  document.addEventListener('keydown', handleDocumentKeydown, {capture: true, signal: abort.signal});
  document.addEventListener('scroll', place, {passive: true, capture: true, signal: abort.signal});
  window.addEventListener('resize', place, {passive: true, signal: abort.signal});
  window.visualViewport?.addEventListener('resize', place, {passive: true, signal: abort.signal});
  window.visualViewport?.addEventListener('scroll', place, {passive: true, signal: abort.signal});
  document.addEventListener('pointerdown', event => {
    if (props.state.current && !event.composedPath().some(node => node instanceof HTMLElement && node.id === 'fluent-read-vocabulary-reencounter')) props.close();
  }, {capture: true, signal: abort.signal});
});
onBeforeUnmount(() => { active = false; previousFocus = null; openedFromEntry = false; stop(); unsubscribe(); media.removeEventListener('change', mediaChanged); abort.abort(); });
</script>
<style scoped>
.reencounter-ui{--brand:var(--fr-color-brand,#ef4776);--brand-strong:var(--fr-color-brand-strong,#d4235a);--brand-action:var(--fr-color-brand-action,#eb3a70);--brand-action-hover:var(--fr-color-brand-action-hover,#dc2d63);--brand-soft:var(--fr-color-brand-soft,#fff0f5);--on-brand:#ffffff;--ink:var(--fr-color-ink,#172033);--muted:var(--fr-color-muted,#5d6678);--surface:var(--fr-color-surface,#ffffff);--soft:var(--fr-color-surface-soft,#f7f8fb);--line:var(--fr-color-line,#e7eaf1);--danger:var(--fr-danger,#b42348);--danger-soft:var(--fr-danger-soft,#fff0f3);--success:var(--fr-success,#147e5c);--success-soft:var(--fr-success-soft,#eaf7f3);--info:var(--fr-info,#2563a6);--info-soft:var(--fr-info-soft,#edf4ff);--shadow-panel:var(--fr-shadow-lg,0 18px 44px rgba(22,27,38,.16),0 2px 8px rgba(22,27,38,.06));--shadow-entry:var(--fr-shadow-md,0 8px 24px rgba(22,27,38,.10),0 1px 3px rgba(22,27,38,.05));color:var(--ink);font:14px/1.65 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color-scheme:light;}
.reencounter-ui.dark{--brand:#f46590;--brand-strong:#ff85ab;--brand-action:#e6376b;--brand-action-hover:#ef4778;--brand-soft:rgba(244,101,144,.16);--on-brand:#ffffff;--ink:#f1f3f7;--muted:#a5aebf;--surface:#1c2028;--soft:#232833;--line:#2f3542;--danger:#f5a3b8;--danger-soft:#3b2029;--success:#8ce0c4;--success-soft:#19322b;--info:#9bc5f2;--info-soft:#1f3045;--shadow-panel:var(--fr-shadow-lg,0 22px 52px rgba(0,0,0,.48),0 4px 12px rgba(0,0,0,.24));--shadow-entry:var(--fr-shadow-md,0 10px 30px rgba(0,0,0,.34),0 2px 6px rgba(0,0,0,.18));color-scheme:dark;}
.reencounter-entry{position:fixed;right:18px;bottom:18px;display:flex;align-items:center;gap:7px;padding:7px 11px!important;box-shadow:var(--shadow-entry);font-size:12px!important;}
.reencounter-ui button{color:var(--ink);font:inherit;background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:6px 10px;cursor:pointer;transition:background-color 120ms cubic-bezier(0.23,1,0.32,1),border-color 120ms cubic-bezier(0.23,1,0.32,1),color 120ms cubic-bezier(0.23,1,0.32,1),transform 120ms cubic-bezier(0.23,1,0.32,1);}
.reencounter-ui button:hover:not(:disabled){background:var(--soft);}.reencounter-ui button:active:not(:disabled){transform:scale(0.985);}.reencounter-ui button:disabled{opacity:.5;cursor:default;}
.reencounter-ui button:focus-visible,.reencounter-ui summary:focus-visible{outline:2px solid var(--brand-strong);outline-offset:2px;}
.reencounter-panel{position:fixed;width:min(410px,calc(100vw - 24px));max-height:calc(100dvh - 24px);overflow:auto;background:var(--surface);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow-panel);padding:16px;overflow-wrap:anywhere;overscroll-behavior:contain;}
.reencounter-panel header,.reencounter-panel footer{display:flex;align-items:center;justify-content:space-between;gap:10px;}.reencounter-panel header{font-size:11px;color:var(--muted);}.reencounter-panel header button{font-size:20px;line-height:1;padding:4px 8px;}
.reencounter-panel h3{font-size:23px;line-height:1.4;margin:10px 0 6px;}.reencounter-panel h4{font-size:11px;color:var(--muted);font-weight:500;margin:0 0 6px;}
.term-heading{margin-bottom:10px;}.term-badges{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;}.status-badge{display:inline-flex;align-items:center;padding:2px 8px;border-radius:9999px;font-size:11px;background:var(--soft);border:1px solid var(--line);color:var(--muted);}.status-badge.is-due{color:var(--brand-strong);background:var(--brand-soft);border-color:color-mix(in srgb,var(--brand) 36%,var(--line));font-weight:600;}
.inline-srs-actions{display:flex;flex-direction:column;gap:8px;margin-top:12px;}.srs-rating-row{display:flex;flex-wrap:wrap;gap:6px;}.save-context-button{align-self:flex-start;font-size:12px;}
.srs-again:hover:not(:disabled){border-color:color-mix(in srgb,var(--danger) 40%,var(--line));background:var(--danger-soft);color:var(--danger);}
.srs-good:hover:not(:disabled){border-color:color-mix(in srgb,var(--success) 40%,var(--line));background:var(--success-soft);color:var(--success);}
.srs-mastered:hover:not(:disabled){border-color:color-mix(in srgb,var(--info) 40%,var(--line));background:var(--info-soft);color:var(--info);}
.sentence-section{margin-top:14px;}.sentence-section blockquote{margin:0;border-left:2px solid var(--brand);padding:8px 11px;background:var(--soft);border-radius:0 8px 8px 0;white-space:pre-wrap;}.sentence-section small{display:block;color:var(--muted);font-size:11px;margin:5px 0;}
.hint{font-size:11px;color:var(--muted);line-height:1.65;}.error{font-size:12px;color:var(--danger);}.meaning-actions{display:flex;gap:8px;margin-top:16px;}.reencounter-ui .primary{background:var(--brand-action);color:var(--on-brand);border-color:var(--brand-action);font-weight:600;}.reencounter-ui .primary:hover:not(:disabled){background:var(--brand-action-hover);border-color:var(--brand-action-hover);}
.saved-reference{margin-top:12px;}.saved-reference summary{color:var(--muted);font-size:11px;cursor:pointer;}.reencounter-panel :deep(.fr-reading-markdown){font-size:13px;margin-top:12px;}
.reencounter-panel footer{border-top:1px solid var(--line);padding-top:10px;margin-top:14px;font-size:11px;}.reencounter-panel nav{display:flex;align-items:center;gap:8px;}.reencounter-panel footer details{margin-left:auto;}.reencounter-panel footer summary{cursor:pointer;color:var(--muted);}.menu{display:grid;gap:6px;margin-top:8px;}
@media (prefers-reduced-motion: reduce){.reencounter-ui button{transition:none;}.reencounter-ui button:active:not(:disabled){transform:none;}}
</style>
