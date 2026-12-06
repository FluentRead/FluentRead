/**
 * @file src/features/vocabulary/content/reencounter.ts
 * 文件职责：把收藏匹配、后台读取、显式内联复习与新语境保存及按需动态加载的隔离 Vue 浮层接入统一内容生命周期。
 * 主要内容：按开关与无痕边界挂载，消息订阅失败或挂载途中失效时回滚扫描器与监听；接收跨页收藏变更，首次命中或打开卡片时再动态导入 ReencounterPanel.vue 并在导入解析后复核生命周期守卫，按需读取选中收藏，支持用户显式点击完成 Again/Good/Mastered 复习及将当前新句保存为语境（绝不被动改库），用代次与取消信号阻止关闭后的迟到回写及浮层复活，支持本次暂停与永久关闭。
 * 模块边界：不访问 Dexie 或模型端点，不更改宿主正文；匹配归 scanner，讲解归既有 reading-assistant 流式客户端，写操作仅经后台词书协议且受无痕与代次守卫保护。
 */
import browser from 'webextension-polyfill';
import {shallowReactive} from 'vue';
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {createVueShadowUi} from '@/src/platform/shadow-ui';
import {config, requestConfigPatch} from '@/src/services/config/store';
import {VOCABULARY_BOOK_CHANGED_MESSAGE, VOCABULARY_BOOK_MESSAGE, type VocabularyBookResponse} from '../protocol';
import {reencounterSnapshot, type ReencounterEntry} from '../domain/reencounter';
import type {VocabularyEntry} from '../learningModel';
import {installReencounterScanner, type ReencounterScanner} from './scanner';
import type {ReencounterOccurrence} from './readingText';
import type {ReencounterInlineReviewRating, ReencounterState} from './reencounterState';

let owner: {dispose: () => void} | undefined;
type ReencounterPanelComponent = typeof import('../ui/ReencounterPanel.vue').default;
let loadedReencounterPanel: ReencounterPanelComponent | undefined;

export function unmountVocabularyReencounter(): void { owner?.dispose(); owner = undefined; }

function sanitizedPageUrl(): string | undefined {
  try {
    const url = new URL(location.href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return undefined;
  }
}

export function mountVocabularyReencounter(ctx: ContentScriptContext, signal: AbortSignal): void {
  if (owner || signal.aborted || ctx.isInvalid || browser.extension.inIncognitoContext || !config.vocabularyReencounterEnabled) return;
  const state = shallowReactive<ReencounterState>({occurrences: [], current: null, saved: null, loading: false, error: '', paused: false});
  const messages = browser.runtime.onMessage;
  let active = true;
  let listGeneration = 0;
  let readGeneration = 0;
  let selfMutationEntryId: string | null = null;
  let selfMutationUntil = 0;
  let preserveCurrentDuringRescan = false;
  let ui: Awaited<ReturnType<typeof createVueShadowUi>> | undefined;
  let uiPending: Promise<void> | undefined;
  let uiFailures = 0;
  let scanner: ReencounterScanner;
  const current = () => active && !signal.aborted && !ctx.isInvalid;
  function close(): void {
    readGeneration += 1;
    preserveCurrentDuringRescan = false;
    state.current = null; state.saved = null; state.loading = false; state.error = '';
    delete state.mutating; delete state.actionNotice; delete state.actionError;
  }
  function ensureUi(): void {
    if (import.meta.env.BROWSER === 'userscript') return;
    if (ui && !ui.shadowHost.isConnected) {ui.remove(); ui = undefined; uiFailures += 1;}
    if (ui || uiPending || !current() || uiFailures >= 2) return;
    const panelPromise = loadedReencounterPanel
      ? Promise.resolve(loadedReencounterPanel)
      : import('../ui/ReencounterPanel.vue').then(({default: panel}) => (loadedReencounterPanel = panel));
    uiPending = panelPromise.then(panel => {
      if (!current()) return undefined;
      return createVueShadowUi(ctx, {
        name: 'fluent-read-vocabulary-reencounter', hostId: 'fluent-read-vocabulary-reencounter', component: panel,
        props: {state, close, open, pause, disable, retry: () => state.current && open(state.current), review, saveSentence},
      });
    }).then(mounted => {
      if (!mounted) return;
      if (!current()) mounted.remove(); else ui = mounted;
    }).catch(() => {uiFailures += 1; /* 可选浮层失效时保留页面，不无限重新挂载。 */ }).finally(() => { uiPending = undefined; });
  }
  async function request<T>(payload: Record<string, unknown>): Promise<T> {
    const response = await browser.runtime.sendMessage({type: VOCABULARY_BOOK_MESSAGE, ...payload}) as VocabularyBookResponse<T>;
    if (!response?.success) throw new Error(response?.error?.message || '收藏暂时无法读取');
    return response.data;
  }
  async function open(occurrence: ReencounterOccurrence): Promise<void> {
    if (!current() || state.paused) return;
    close();
    const generation = readGeneration;
    state.current = occurrence; state.loading = true; ensureUi();
    try {
      const saved = await request<ReencounterEntry>({action: 'reencounterGet', entryId: occurrence.entry.id});
      if (current() && generation === readGeneration) state.saved = saved;
    } catch (error) {
      if (current() && generation === readGeneration) state.error = error instanceof Error ? error.message : '收藏暂时无法读取';
    } finally { if (current() && generation === readGeneration) state.loading = false; }
  }
  async function review(rating: ReencounterInlineReviewRating): Promise<void> {
    if (!current() || state.paused || state.mutating || !state.current || !state.saved || browser.extension.inIncognitoContext) return;
    const generation = readGeneration;
    const entryId = state.saved.id;
    selfMutationEntryId = entryId; selfMutationUntil = Date.now() + 3_000;
    state.mutating = true; state.actionError = ''; state.actionNotice = '';
    try {
      const payload = rating === 'manual-mastered'
        ? {action: 'setMastery', entryId}
        : {action: 'review', entryId, rating};
      const result = await request<{entry?: VocabularyEntry}>(payload);
      if (!current() || generation !== readGeneration) return;
      if (result?.entry) state.saved = reencounterSnapshot(result.entry);
      selfMutationUntil = Date.now() + 3_000;
      state.actionNotice = 'readingMemory.reencounterReviewed';
    } catch (error) {
      if (current() && generation === readGeneration) {
        state.actionError = error instanceof Error ? error.message : 'readingMemory.reencounterReviewFailed';
      }
    } finally {
      if (current() && generation === readGeneration) state.mutating = false;
    }
  }
  async function saveSentence(): Promise<void> {
    if (!current() || state.paused || state.mutating || !state.current || !state.saved || browser.extension.inIncognitoContext) return;
    const sentence = state.current.sentence.trim();
    if (!sentence) return;
    const generation = readGeneration;
    selfMutationEntryId = state.saved.id; selfMutationUntil = Date.now() + 3_000;
    state.mutating = true; state.actionError = ''; state.actionNotice = '';
    try {
      const updated = await request<VocabularyEntry>({
        action: 'upsert',
        input: {
          sourceLanguage: state.saved.sourceLanguage,
          targetLanguage: config.to,
          term: state.saved.term,
          translation: '',
          context: {
            text: sentence,
            sourceUrl: sanitizedPageUrl(),
            pageTitle: document.title,
            capturedAt: Date.now(),
          },
        },
      });
      if (!current() || generation !== readGeneration) return;
      if (updated) state.saved = reencounterSnapshot(updated);
      selfMutationUntil = Date.now() + 3_000;
      state.actionNotice = 'readingMemory.reencounterSentenceSaved';
    } catch (error) {
      if (current() && generation === readGeneration) {
        state.actionError = error instanceof Error ? error.message : 'readingMemory.reencounterSaveFailed';
      }
    } finally {
      if (current() && generation === readGeneration) state.mutating = false;
    }
  }
  async function load(): Promise<void> {
    const generation = ++listGeneration;
    try {
      const entries = await request<ReencounterEntry[]>({action: 'reencounterList'});
      if (current() && generation === listGeneration && !state.paused) scanner.setEntries(entries);
    } catch {
      if (current() && generation === listGeneration) scanner.setEntries([]);
    }
  }
  function pause(): void { state.paused = true; listGeneration += 1; close(); scanner.dispose(); }
  async function disable(): Promise<void> {
    try { await requestConfigPatch({vocabularyReencounterEnabled: false}, browser.runtime.sendMessage.bind(browser.runtime)); }
    catch (error) { if (current()) state.error = error instanceof Error ? error.message : '设置保存失败'; }
  }
  const changed = (message: unknown): undefined => {
    if (current() && (message as {type?: string})?.type === VOCABULARY_BOOK_CHANGED_MESSAGE && !state.paused) {
      const msgEntryId = (message as {entryId?: unknown}).entryId;
      const selfMutated = Boolean(
        state.current && state.saved && (
          state.mutating
          || (selfMutationEntryId === state.saved.id && Date.now() <= selfMutationUntil
            && (typeof msgEntryId !== 'string' || msgEntryId === selfMutationEntryId))
        ),
      );
      if (selfMutated) preserveCurrentDuringRescan = true;
      else close();
      void load();
    }
    return undefined;
  };
  scanner = installReencounterScanner(document, {
    changed(occurrences) {
      if (!current()) return;
      state.occurrences = occurrences;
      const selected = state.current;
      if (selected) {
        const match = occurrences.find(item => item.entry.id === selected.entry.id && item.sentence === selected.sentence
          && item.ranges[0].startContainer === selected.ranges[0].startContainer && item.ranges[0].startOffset === selected.ranges[0].startOffset);
        if (match) {
          preserveCurrentDuringRescan = false;
          state.current = match;
        } else if (!preserveCurrentDuringRescan || occurrences.length > 0) {
          close();
        }
      }
      if (occurrences.length) ensureUi();
    },
    open: occurrence => { void open(occurrence); },
  });
  const instance = {dispose() {
    if (!active) return;
    active = false; listGeneration += 1; close(); scanner.dispose(); ui?.remove(); ui = undefined;
    try { messages.removeListener(changed); } catch { /* 扩展重载后仍须释放页面资源。 */ }
    signal.removeEventListener('abort', instance.dispose);
    if (owner === instance) owner = undefined;
  }};
  owner = instance;
  try {
    messages.addListener(changed);
    signal.addEventListener('abort', instance.dispose, {once: true});
  } catch (error) {
    instance.dispose();
    throw error;
  }
  if (!current()) {instance.dispose(); return;}
  void load();
}
