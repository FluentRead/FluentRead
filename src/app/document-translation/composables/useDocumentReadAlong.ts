/**
 * @file src/app/document-translation/composables/useDocumentReadAlong.ts
 * 文件职责：管理文档工作台的朗读伴读（Read Along）控制条、扩展后台端口连接、Web Speech 回退、富文本 iframe 安全留白及高亮联动。
 * 主要内容：导出 useDocumentReadAlong composable，封装朗读队列同步、播放/暂停/恢复/停止/步进、轨道/倍速/跟随切换以及卸载清理。
 * 模块边界：不直接解析文档或写入译文，仅通过回调读取当前文档、译文、语言与 iframe 引用。
 */
import {ref, watch, type Ref} from 'vue';
import browser from 'webextension-polyfill';
import {
  buildReadAlongQueue,
  createReadAlongController,
  createReadAlongHighlighter,
  READ_ALONG_PORT_NAME,
  type ParsedDocument,
  type ReadAlongController,
  type ReadAlongPortLike,
  type ReadAlongStateSnapshot,
  type ReadAlongTrack,
} from '@/src/app/document-translation';

export interface UseDocumentReadAlongOptions {
  parsedDocument: Ref<ParsedDocument | null>;
  translatedSegments: Ref<readonly string[]>;
  isRichDocument: Ref<boolean>;
  isEpubDocument: Ref<boolean>;
  epubChapterIndex: Ref<number>;
  readerTab: Ref<'read' | 'edit'>;
  richFrame: Ref<HTMLIFrameElement | null>;
  getSourceLanguage: () => string;
  getTargetLanguage: () => string;
  t: (key: string) => string;
}

export function useDocumentReadAlong(options: UseDocumentReadAlongOptions) {
  const readAlongOpen = ref(false);
  const readAlongScrollPaused = ref(false);
  const readAlongState = ref<ReadAlongStateSnapshot>({
    phase: 'idle',
    track: 'bilingual-alternating',
    rate: 1,
    followViewport: true,
    activeIndex: -1,
    totalCount: 0,
  });
  let readAlongController: ReadAlongController | null = null;
  const readAlongHighlighter = createReadAlongHighlighter({
    onUserScrollInterrupt: () => readAlongController?.markUserScrollInterrupt(),
    reducedMotion: () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true,
  });

  function createWebSpeechReadAlongFallback() {
    return (
      utterance: {text: string; language: string},
      rate: number,
      callbacks: {onStart: () => void; onBoundary: (charIndex: number) => void; onEnd: () => void; onError: (message: string) => void},
    ) => {
      const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined;
      const UtteranceCtor = typeof window !== 'undefined' ? window.SpeechSynthesisUtterance : undefined;
      if (!synth || typeof UtteranceCtor !== 'function') {
        callbacks.onError(options.t('readAlong.error.webSpeechUnsupported'));
        return () => undefined;
      }
      const speech = new UtteranceCtor(utterance.text);
      speech.lang = utterance.language;
      speech.rate = rate;
      let active = true;
      speech.onstart = () => { if (active) callbacks.onStart(); };
      speech.onboundary = (event: SpeechSynthesisEvent) => { if (active && typeof event.charIndex === 'number') callbacks.onBoundary(event.charIndex); };
      speech.onend = () => { if (active) callbacks.onEnd(); };
      speech.onerror = (event: SpeechSynthesisErrorEvent) => { if (active) callbacks.onError(event.error || options.t('readAlong.error.webSpeechFailed')); };
      synth.cancel();
      synth.speak(speech);
      return () => {
        active = false;
        try { synth.cancel(); } catch { /* 忽略清理错误 */ }
      };
    };
  }

  function ensureReadAlongController(): ReadAlongController {
    if (readAlongController) return readAlongController;
    const sessionId = `doc-ra-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    readAlongController = createReadAlongController({
      sessionId,
      connectPort: () => {
        try {
          if (typeof browser?.runtime?.connect === 'function') {
            return browser.runtime.connect({name: READ_ALONG_PORT_NAME}) as unknown as ReadAlongPortLike;
          }
        } catch {
          // 扩展端口不可用时自动回退至 Web Speech。
        }
        return null;
      },
      fallbackSpeak: createWebSpeechReadAlongFallback(),
      highlighter: readAlongHighlighter,
      onStateChange: (snapshot) => { readAlongState.value = snapshot; },
      onFollowPausedChange: (paused) => { readAlongScrollPaused.value = paused; },
    });
    return readAlongController;
  }

  function syncReadAlongQueue(): void {
    const doc = options.parsedDocument.value;
    const controller = ensureReadAlongController();
    if (!doc) {
      controller.setQueue([]);
      return;
    }
    const targetDoc = options.isRichDocument.value ? (options.richFrame.value?.contentDocument ?? null) : window.document;
    readAlongHighlighter.attach(targetDoc);
    const queue = buildReadAlongQueue(doc, options.translatedSegments.value, {
      track: readAlongState.value.track,
      sourceLanguage: options.getSourceLanguage() || 'auto',
      targetLanguage: options.getTargetLanguage() || 'zh-CN',
      ...(options.isEpubDocument.value ? {chapterIndex: options.epubChapterIndex.value} : {}),
    });
    controller.setQueue(queue);
  }

  function syncRichReadAlongSafePadding(frameDoc: Document | null = options.richFrame.value?.contentDocument ?? null): void {
    const body = frameDoc?.body;
    if (!body) return;
    if (readAlongOpen.value && options.readerTab.value === 'read' && options.parsedDocument.value) {
      body.style.paddingBottom = '92px';
    } else {
      body.style.removeProperty('padding-bottom');
    }
  }

  function toggleReadAlongBar(): void {
    if (readAlongOpen.value) {
      closeReadAlongBar();
      return;
    }
    readAlongOpen.value = true;
    syncRichReadAlongSafePadding();
    syncReadAlongQueue();
  }

  function closeReadAlongBar(): void {
    readAlongController?.stop();
    readAlongHighlighter.clear();
    readAlongOpen.value = false;
    syncRichReadAlongSafePadding();
  }

  function startReadAlong(): void { ensureReadAlongController().play(); }
  function pauseReadAlong(): void { readAlongController?.pause(); }
  function resumeReadAlong(): void { readAlongController?.resume(); }
  function stopReadAlong(): void { readAlongController?.stop(); }
  function stepReadAlong(delta: -1 | 1): void { readAlongController?.step(delta); }
  function changeReadAlongTrack(track: ReadAlongTrack): void {
    ensureReadAlongController().setTrack(track);
    syncReadAlongQueue();
  }
  function changeReadAlongRate(rate: number): void { ensureReadAlongController().setRate(rate); }
  function toggleReadAlongFollow(): void { ensureReadAlongController().setFollowViewport(!readAlongState.value.followViewport); }
  function returnToReadAlongActive(): void { readAlongController?.returnToActive(); }

  watch([options.parsedDocument, options.epubChapterIndex], () => {
    syncRichReadAlongSafePadding();
    if (!readAlongOpen.value) return;
    readAlongController?.stop();
    readAlongHighlighter.clear();
    syncReadAlongQueue();
  });

  watch(options.readerTab, () => {
    syncRichReadAlongSafePadding();
  });

  function dispose(): void {
    readAlongController?.dispose();
    readAlongController = null;
    readAlongHighlighter.dispose();
  }

  return {
    readAlongOpen,
    readAlongScrollPaused,
    readAlongState,
    syncReadAlongQueue,
    syncRichReadAlongSafePadding,
    toggleReadAlongBar,
    closeReadAlongBar,
    startReadAlong,
    pauseReadAlong,
    resumeReadAlong,
    stopReadAlong,
    stepReadAlong,
    changeReadAlongTrack,
    changeReadAlongRate,
    toggleReadAlongFollow,
    returnToReadAlongActive,
    dispose,
  };
}
